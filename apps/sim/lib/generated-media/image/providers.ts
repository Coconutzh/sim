import { GoogleGenAI, type Part } from '@google/genai'
import { createLogger } from '@sim/logger'
import { generateShortId } from '@sim/utils/id'
import { resolveContentServiceForRuntime } from '@/lib/content-canvas/service-config'
import type { UserFileLike } from '@/lib/core/utils/user-file'
import {
  type ImageAspectRatioValue,
  type ImageGenerationModelId,
  type ImageMaskEditModelId,
  type ImageResolutionValue,
  mapImageAspectRatioToProviderSize,
} from '@/lib/generated-media/image/image-generation-utils'

const logger = createLogger('GeneratedImageProviders')
const EVOLINK_IMAGE_TASK_POLL_INTERVAL_MS = 1000
const EVOLINK_IMAGE_TASK_DEFAULT_MAX_ATTEMPTS = 90
const EVOLINK_PRO_IMAGE_TASK_MAX_ATTEMPTS = 301
const EVOLINK_FILE_UPLOAD_BASE_URL = 'https://files-api.evolink.ai/api/v1'
const GEMINI_PRO_IMAGE_MODEL = 'gemini-3-pro-image' as const
const GEMINI_PRO_IMAGE_PREVIEW_MODEL = 'gemini-3-pro-image-preview' as const
const GPT_IMAGE_2_MODEL = 'gpt-image-2' as const

type ImageMaskEditQuality = 'low' | 'medium' | 'high'
type ProviderImageModelId = ImageGenerationModelId | ImageMaskEditModelId

// Keep persisted canvas IDs and credit tiers stable across Ark model retirements.
const JIMENG_PROVIDER_MODEL_MAP: Partial<Record<ImageGenerationModelId, string>> = {
  'jimeng-4.0': 'doubao-seedream-4-0-20260415',
  'jimeng-4.5': 'doubao-seedream-5-0-pro-260628',
}

interface GenerateImageWithProviderInput {
  model: ProviderImageModelId
  prompt: string
  aspectRatio: ImageAspectRatioValue
  resolution?: ImageResolutionValue
  referenceContext?: {
    text: string[]
    images: UserFileLike[]
  }
  maskImage?: UserFileLike
  maskEditQuality?: ImageMaskEditQuality
  logContext?: {
    tool?: string
    sourceBytes?: number
    maskBytes?: number
    referenceBytes?: number
    sourceWidth?: number
    sourceHeight?: number
    maskWidth?: number
    maskHeight?: number
    normalizedMaskWidth?: number
    normalizedMaskHeight?: number
  }
  abortSignal?: AbortSignal
}

export interface GeneratedImageProviderResult {
  buffer: Buffer
  mimeType: string
  provider: string
  providerModel: string
  revisedPrompt?: string
}

function throwIfAborted(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) {
    throw new Error('Request was cancelled')
  }
}

function inferMimeTypeFromUrl(url: string | undefined): string {
  if (!url) return 'image/png'
  const lower = url.toLowerCase()
  if (lower.includes('.jpg') || lower.includes('.jpeg')) return 'image/jpeg'
  if (lower.includes('.webp')) return 'image/webp'
  return 'image/png'
}

function buildImagePrompt({
  prompt,
  aspectRatio,
  resolution,
  referenceContext,
}: Pick<
  GenerateImageWithProviderInput,
  'prompt' | 'aspectRatio' | 'resolution' | 'referenceContext'
>) {
  const textSections = [...(referenceContext?.text ?? [])].filter(
    (section) => section.trim().length > 0
  )
  return [
    prompt,
    ...textSections.map((section, index) => `Reference context ${index + 1}:\n${section}`),
    resolution ? `Use ${resolution} output resolution.` : null,
    `Use a ${aspectRatio} aspect ratio.`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

function decodeDataUrlImage(url: string) {
  const match = url.match(/^data:([^;]+);base64,(.+)$/)
  if (!match) return null

  return {
    mimeType: match[1] || 'image/png',
    buffer: Buffer.from(match[2], 'base64'),
  }
}

function parseCompatibleImagePayload(payload: any): {
  buffer: Buffer
  mimeType: string
  revisedPrompt?: string
} | null {
  const candidateResults = [
    ...(Array.isArray(payload?.data) ? payload.data : []),
    ...(Array.isArray(payload?.images) ? payload.images : []),
    ...(Array.isArray(payload?.output) ? payload.output : []),
    ...(Array.isArray(payload?.choices?.[0]?.message?.images)
      ? payload.choices[0].message.images
      : []),
    ...(Array.isArray(payload?.choices?.[0]?.message?.content)
      ? payload.choices[0].message.content
      : []),
  ]

  for (const item of candidateResults) {
    if (!item || typeof item !== 'object') continue

    const directBase64 =
      typeof item.b64_json === 'string'
        ? item.b64_json
        : typeof item.image_base64 === 'string'
          ? item.image_base64
          : typeof item.base64 === 'string'
            ? item.base64
            : null
    if (directBase64) {
      return {
        buffer: Buffer.from(directBase64, 'base64'),
        mimeType:
          typeof item.mime_type === 'string'
            ? item.mime_type
            : typeof item.mimeType === 'string'
              ? item.mimeType
              : 'image/png',
        revisedPrompt:
          typeof item.revised_prompt === 'string'
            ? item.revised_prompt
            : typeof payload?.choices?.[0]?.message?.content === 'string'
              ? payload.choices[0].message.content
              : undefined,
      }
    }

    const dataUrl =
      typeof item.url === 'string'
        ? item.url
        : typeof item.image_url?.url === 'string'
          ? item.image_url.url
          : null
    if (dataUrl) {
      const decoded = decodeDataUrlImage(dataUrl)
      if (decoded) {
        return {
          buffer: decoded.buffer,
          mimeType: decoded.mimeType,
          revisedPrompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined,
        }
      }
    }
  }

  return null
}

function getProviderErrorMessage(payload: Record<string, unknown>, fallback: string): string {
  return (
    (payload.error as { message?: string } | undefined)?.message ||
    (typeof payload.message === 'string' ? payload.message : undefined) ||
    fallback
  )
}

function getProviderErrorCategory(errorMessage: string): string {
  const normalizedMessage = errorMessage.toLowerCase()
  if (normalizedMessage.includes('invalid parameters')) return 'invalid_parameters'
  if (normalizedMessage.includes('no available service')) return 'model_unavailable'
  if (normalizedMessage.includes('timed out') || normalizedMessage.includes('did not complete')) {
    return 'timeout'
  }
  if (normalizedMessage.includes('cancelled') || normalizedMessage.includes('aborted')) {
    return 'cancelled'
  }
  return 'provider_error'
}

function getGeminiCompatibleImageRequestLogContext({
  model,
  aspectRatio,
  resolution,
  imageUrlCount,
  hasMaskUrl,
  error,
  logContext,
}: Pick<GenerateImageWithProviderInput, 'model' | 'aspectRatio' | 'resolution' | 'logContext'> & {
  imageUrlCount: number
  hasMaskUrl?: boolean
  error: string
}) {
  return {
    tool: logContext?.tool ?? 'image_generation',
    model,
    size: isGeminiProImageModel(model) || isGptImage2Model(model) ? aspectRatio : resolution,
    quality: isGeminiProImageModel(model) && resolution ? resolution : null,
    imageUrlCount,
    hasMaskUrl: hasMaskUrl ?? null,
    sourceBytes: logContext?.sourceBytes ?? null,
    maskBytes: logContext?.maskBytes ?? null,
    referenceBytes: logContext?.referenceBytes ?? null,
    sourceWidth: logContext?.sourceWidth ?? null,
    sourceHeight: logContext?.sourceHeight ?? null,
    maskWidth: logContext?.maskWidth ?? null,
    maskHeight: logContext?.maskHeight ?? null,
    normalizedMaskWidth: logContext?.normalizedMaskWidth ?? null,
    normalizedMaskHeight: logContext?.normalizedMaskHeight ?? null,
    errorCategory: getProviderErrorCategory(error),
    error,
  }
}

function getEvolinkFileUploadErrorMessage(
  payload: Record<string, unknown>,
  fallback: string
): string {
  return (
    getProviderErrorMessage(payload, '') ||
    (typeof payload.msg === 'string' ? payload.msg : undefined) ||
    fallback
  )
}

function isEvolinkCompatibleBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.endsWith('evolink.ai')
  } catch {
    return false
  }
}

function getCompatibleImageDataUrl(image: UserFileLike): string | null {
  if (image.base64 && image.type) {
    return `data:${image.type};base64,${image.base64}`
  }

  const url = image.url?.trim()
  if (url?.startsWith('data:image/')) {
    return url
  }

  return null
}

function getCompatibleImageFileName(image: UserFileLike): string | undefined {
  const name = image.name?.trim()
  if (name) return name

  const keyFileName = image.key?.split('/').pop()?.trim()
  if (keyFileName) return keyFileName

  if (image.type?.includes('jpeg') || image.type?.includes('jpg')) return 'reference.jpg'
  if (image.type?.includes('webp')) return 'reference.webp'
  if (image.type?.includes('gif')) return 'reference.gif'
  return 'reference.png'
}

function getEvolinkUploadFileName(image: UserFileLike): string {
  const fileName = getCompatibleImageFileName(image) ?? 'reference.png'
  const lastDot = fileName.lastIndexOf('.')
  const hasExtension = lastDot > 0 && lastDot < fileName.length - 1
  const rawStem = hasExtension ? fileName.slice(0, lastDot) : fileName
  const extension = hasExtension
    ? fileName.slice(lastDot)
    : image.type?.includes('jpeg') || image.type?.includes('jpg')
      ? '.jpg'
      : image.type?.includes('webp')
        ? '.webp'
        : image.type?.includes('gif')
          ? '.gif'
          : '.png'
  const stem = rawStem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'reference'
  return `${stem.slice(0, 80)}-${generateShortId()}${extension}`
}

function getUploadedEvolinkFileUrl(payload: Record<string, unknown>): string | null {
  const data = payload.data
  if (!data || typeof data !== 'object') return null
  const fileUrl = (data as Record<string, unknown>).file_url
  return typeof fileUrl === 'string' && fileUrl.trim().length > 0 ? fileUrl : null
}

async function uploadEvolinkBase64Image({
  apiKey,
  image,
  dataUrl,
  abortSignal,
}: {
  apiKey: string
  image: UserFileLike
  dataUrl: string
  abortSignal?: AbortSignal
}): Promise<string> {
  const response = await fetch(`${EVOLINK_FILE_UPLOAD_BASE_URL}/files/upload/base64`, {
    method: 'POST',
    signal: abortSignal,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      base64_data: dataUrl,
      file_name: getEvolinkUploadFileName(image),
      upload_path: 'sim-content-canvas',
    }),
  })

  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    throw new Error(
      getEvolinkFileUploadErrorMessage(payload, `Evolink image upload failed (${response.status})`)
    )
  }

  const fileUrl = getUploadedEvolinkFileUrl(payload)
  if (!fileUrl) {
    throw new Error('Evolink image upload returned no file URL')
  }

  return fileUrl
}

async function toCompatibleImageUrl({
  image,
  baseUrl,
  apiKey,
  abortSignal,
}: {
  image: UserFileLike
  baseUrl: string
  apiKey: string
  abortSignal?: AbortSignal
}): Promise<string | null> {
  const dataUrl = getCompatibleImageDataUrl(image)
  if (dataUrl) {
    if (isEvolinkCompatibleBaseUrl(baseUrl)) {
      return uploadEvolinkBase64Image({ apiKey, image, dataUrl, abortSignal })
    }
    return dataUrl
  }

  const url = image.url?.trim()
  return url && url.length > 0 ? url : null
}

function toArkImageInput(image: UserFileLike): string | null {
  const dataUrl = getCompatibleImageDataUrl(image)
  if (dataUrl) return dataUrl

  const url = image.url?.trim()
  return url && url.length > 0 ? url : null
}

function buildArkImageRequestBody({
  providerModel,
  prompt,
  aspectRatio,
  referenceImages,
}: {
  providerModel: string
  prompt: string
  aspectRatio: ImageAspectRatioValue
  referenceImages: string[]
}): Record<string, unknown> {
  return {
    model: providerModel,
    prompt,
    size: mapImageAspectRatioToProviderSize(aspectRatio),
    response_format: 'b64_json',
    ...(referenceImages.length === 1
      ? { image: referenceImages[0] }
      : referenceImages.length > 1
        ? { image: referenceImages }
        : {}),
  }
}

function extractTaskId(payload: Record<string, unknown>): string | null {
  const data = payload.data
  if (typeof payload.task_id === 'string') return payload.task_id
  if (typeof payload.taskId === 'string') return payload.taskId
  if (typeof payload.id === 'string') return payload.id
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    if (typeof record.task_id === 'string') return record.task_id
    if (typeof record.taskId === 'string') return record.taskId
    if (typeof record.id === 'string') return record.id
  }
  return null
}

function getTaskStatus(payload: Record<string, unknown>): string | null {
  const status = payload.status
  if (typeof status === 'string') return status.toLowerCase()
  const data = payload.data
  if (data && typeof data === 'object') {
    const dataStatus = (data as Record<string, unknown>).status
    if (typeof dataStatus === 'string') return dataStatus.toLowerCase()
  }
  return null
}

function collectImageUrls(value: unknown, urls: string[] = []): string[] {
  if (!value) return urls
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value) || value.startsWith('data:image/')) {
      urls.push(value)
    }
    return urls
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectImageUrls(item, urls)
    }
    return urls
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['url', 'image_url', 'imageUrl', 'origin_image_url']) {
      collectImageUrls(record[key], urls)
    }
    for (const key of [
      'images',
      'image_urls',
      'imageUrls',
      'output',
      'result',
      'results',
      'data',
    ]) {
      collectImageUrls(record[key], urls)
    }
  }
  return urls
}

function extractGeneratedImageUrl(payload: Record<string, unknown>): string | null {
  const resultFields = [
    payload.output,
    payload.result,
    payload.results,
    payload.images,
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>).output
      : undefined,
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>).result
      : undefined,
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>).results
      : undefined,
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>).images
      : undefined,
  ]

  for (const field of resultFields) {
    const [url] = collectImageUrls(field)
    if (url) return url
  }

  return collectImageUrls(payload)[0] ?? null
}

function isSuccessfulTaskStatus(status: string | null): boolean {
  return (
    status === 'succeeded' || status === 'success' || status === 'completed' || status === 'done'
  )
}

function isFailedTaskStatus(status: string | null): boolean {
  return status === 'failed' || status === 'failure' || status === 'error' || status === 'cancelled'
}

function isProviderInvalidParametersError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes('invalid parameters')
}

function isModelFallbackError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  return (
    message.includes('not found') ||
    message.includes('unsupported') ||
    message.includes('invalid model') ||
    message.includes('unknown model') ||
    message.includes('no available service for model')
  )
}

function isGeminiProImageModel(model: ProviderImageModelId): boolean {
  return model === GEMINI_PRO_IMAGE_MODEL || model === GEMINI_PRO_IMAGE_PREVIEW_MODEL
}

function isGptImage2Model(model: ProviderImageModelId): model is ImageMaskEditModelId {
  return model === GPT_IMAGE_2_MODEL
}

function getEvolinkImageTaskMaxAttempts(model: ProviderImageModelId): number {
  return isGeminiProImageModel(model) || isGptImage2Model(model)
    ? EVOLINK_PRO_IMAGE_TASK_MAX_ATTEMPTS
    : EVOLINK_IMAGE_TASK_DEFAULT_MAX_ATTEMPTS
}

function resolveGeminiCompatibleServiceModel(model: ProviderImageModelId): ImageGenerationModelId {
  return isGptImage2Model(model) ? GEMINI_PRO_IMAGE_PREVIEW_MODEL : model
}

function buildGeminiCompatibleImageRequestBody({
  model,
  prompt,
  aspectRatio,
  resolution,
  referenceContext,
  imageUrls,
  maskUrl,
  maskEditQuality,
}: Pick<
  GenerateImageWithProviderInput,
  'model' | 'prompt' | 'aspectRatio' | 'resolution' | 'referenceContext' | 'maskEditQuality'
> & {
  imageUrls: string[]
  maskUrl?: string
}): Record<string, unknown> {
  const requestBody: Record<string, unknown> = {
    model,
    prompt: buildImagePrompt({ prompt, aspectRatio, resolution, referenceContext }),
  }

  if (isGptImage2Model(model)) {
    requestBody.size = aspectRatio
    if (resolution) requestBody.resolution = resolution
    requestBody.quality = maskEditQuality ?? 'medium'
    if (maskUrl) requestBody.mask_url = maskUrl
  } else if (isGeminiProImageModel(model) && resolution) {
    requestBody.size = aspectRatio
    requestBody.quality = resolution
  } else {
    requestBody.size = resolution ?? aspectRatio
  }

  if (imageUrls.length > 0) {
    requestBody.image_urls = imageUrls
  }

  return requestBody
}

async function delay(ms: number, abortSignal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(resolve, ms)
    abortSignal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout)
        reject(new Error('Request was cancelled'))
      },
      { once: true }
    )
  })
}

async function generateImageWithGeminiNative({
  model,
  prompt,
  aspectRatio,
  resolution,
  referenceContext,
  abortSignal,
}: GenerateImageWithProviderInput): Promise<GeneratedImageProviderResult> {
  throwIfAborted(abortSignal)
  const service = await resolveContentServiceForRuntime({ capability: 'image', modelId: model })
  if (!service.apiKey) {
    throw new Error(`No API key configured for content-canvas image model ${model}`)
  }

  const ai = new GoogleGenAI({ apiKey: service.apiKey })
  const parts: Part[] = []

  for (const image of referenceContext?.images ?? []) {
    if (!image.base64 || !image.type) continue
    parts.push({
      inlineData: {
        mimeType: image.type,
        data: image.base64,
      },
    })
  }

  parts.push({
    text: buildImagePrompt({ prompt, aspectRatio, resolution, referenceContext }),
  })

  const config: {
    responseModalities: string[]
    imageConfig?: { imageSize: ImageResolutionValue }
  } = {
    responseModalities: ['IMAGE', 'TEXT'],
    ...(resolution ? { imageConfig: { imageSize: resolution } } : {}),
  }

  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config,
  })
  throwIfAborted(abortSignal)

  const responseParts = response.candidates?.[0]?.content?.parts ?? []
  const imagePart = responseParts.find((part) => part.inlineData?.data)
  if (!imagePart?.inlineData?.data) {
    throw new Error('Gemini image request returned no image data')
  }

  return {
    buffer: Buffer.from(imagePart.inlineData.data, 'base64'),
    mimeType: imagePart.inlineData.mimeType || 'image/png',
    provider: 'gemini',
    providerModel: model,
    revisedPrompt:
      responseParts
        .map((part) => part.text)
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .join(' ')
        .trim() || undefined,
  }
}

async function generateImageWithGeminiCompatible({
  model,
  prompt,
  aspectRatio,
  resolution,
  referenceContext,
  maskImage,
  maskEditQuality,
  logContext,
  abortSignal,
}: GenerateImageWithProviderInput): Promise<GeneratedImageProviderResult> {
  throwIfAborted(abortSignal)
  const service = await resolveContentServiceForRuntime({
    capability: 'image',
    modelId: resolveGeminiCompatibleServiceModel(model),
  })
  if (!service.apiKey) {
    throw new Error(`No API key configured for content-canvas image model ${model}`)
  }
  const apiKey = service.apiKey

  const baseUrl = service.baseUrl.replace(/\/$/, '')
  const imageUrls = (
    await Promise.all(
      (referenceContext?.images ?? []).map((image) =>
        toCompatibleImageUrl({
          image,
          baseUrl,
          apiKey,
          abortSignal,
        })
      )
    )
  ).filter((value): value is string => Boolean(value))
  const maskUrl = maskImage
    ? await toCompatibleImageUrl({
        image: maskImage,
        baseUrl,
        apiKey,
        abortSignal,
      })
    : undefined
  const response = await fetch(`${baseUrl}/images/generations`, {
    method: 'POST',
    signal: abortSignal,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(
      buildGeminiCompatibleImageRequestBody({
        model,
        prompt,
        aspectRatio,
        resolution,
        referenceContext,
        imageUrls,
        maskUrl: maskUrl ?? undefined,
        maskEditQuality,
      })
    ),
  })

  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const errorMessage = getProviderErrorMessage(
      payload,
      `Gemini compatible image request failed (${response.status})`
    )
    logger.error('Gemini compatible image request failed', {
      status: response.status,
      ...getGeminiCompatibleImageRequestLogContext({
        model,
        aspectRatio,
        resolution,
        imageUrlCount: imageUrls.length,
        hasMaskUrl: Boolean(maskUrl),
        error: errorMessage,
        logContext,
      }),
    })
    throw new Error(
      getProviderErrorMessage(
        payload,
        `Gemini compatible image request failed (${response.status})`
      )
    )
  }

  const immediateResult = parseCompatibleImagePayload(payload)
  if (immediateResult) {
    return {
      buffer: immediateResult.buffer,
      mimeType: immediateResult.mimeType,
      provider: 'gemini-compatible',
      providerModel: model,
      revisedPrompt: immediateResult.revisedPrompt,
    }
  }

  const taskId = extractTaskId(payload)
  if (!taskId) {
    throw new Error('Gemini compatible image request returned no task id')
  }

  let imageUrl: string | null = null
  let taskPayload: Record<string, unknown> = payload
  const maxAttempts = getEvolinkImageTaskMaxAttempts(model)
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfAborted(abortSignal)
    if (attempt > 0) {
      await delay(EVOLINK_IMAGE_TASK_POLL_INTERVAL_MS, abortSignal)
    }

    const taskResponse = await fetch(`${baseUrl}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      signal: abortSignal,
      headers: {
        Authorization: `Bearer ${service.apiKey}`,
      },
    })
    taskPayload = (await taskResponse.json().catch(() => ({}))) as Record<string, unknown>
    if (!taskResponse.ok) {
      throw new Error(
        getProviderErrorMessage(
          taskPayload,
          `Gemini compatible image task request failed (${taskResponse.status})`
        )
      )
    }

    const status = getTaskStatus(taskPayload)
    const generatedImageUrl = extractGeneratedImageUrl(taskPayload)
    if (generatedImageUrl && (isSuccessfulTaskStatus(status) || !status)) {
      imageUrl = generatedImageUrl
      break
    }
    if (isFailedTaskStatus(status)) {
      const errorMessage = getProviderErrorMessage(
        taskPayload,
        'Gemini compatible image task failed'
      )
      logger.error('Gemini compatible image task failed', {
        taskId,
        status,
        ...getGeminiCompatibleImageRequestLogContext({
          model,
          aspectRatio,
          resolution,
          imageUrlCount: imageUrls.length,
          hasMaskUrl: Boolean(maskUrl),
          error: errorMessage,
          logContext,
        }),
      })
      throw new Error(errorMessage)
    }
  }

  if (!imageUrl) {
    const waitSeconds = Math.round(((maxAttempts - 1) * EVOLINK_IMAGE_TASK_POLL_INTERVAL_MS) / 1000)
    throw new Error(
      `Gemini compatible image task ${taskId} for model ${model} did not complete within ${waitSeconds}s`
    )
  }

  throwIfAborted(abortSignal)
  const imageResponse = await fetch(imageUrl, { signal: abortSignal })
  if (!imageResponse.ok) {
    throw new Error(`Failed to download generated image (${imageResponse.status})`)
  }

  return {
    buffer: Buffer.from(await imageResponse.arrayBuffer()),
    mimeType: imageResponse.headers.get('content-type') || inferMimeTypeFromUrl(imageUrl),
    provider: 'gemini-compatible',
    providerModel: model,
    revisedPrompt:
      typeof taskPayload.revised_prompt === 'string' ? taskPayload.revised_prompt : undefined,
  }
}

function getArkImageMimeType(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  throw new Error('图片服务未返回有效的图片格式，请重试。')
}

async function generateImageWithArk({
  model,
  prompt,
  aspectRatio,
  referenceContext,
  abortSignal,
}: GenerateImageWithProviderInput): Promise<GeneratedImageProviderResult> {
  throwIfAborted(abortSignal)
  const service = await resolveContentServiceForRuntime({ capability: 'image', modelId: model })
  if (!service.apiKey) {
    throw new Error(`No API key configured for content-canvas image model ${model}`)
  }

  const providerModel = isGptImage2Model(model) ? undefined : JIMENG_PROVIDER_MODEL_MAP[model]
  if (!providerModel) {
    throw new Error(`Unsupported image model: ${model}`)
  }

  const promptWithReferenceText = [
    prompt,
    ...(referenceContext?.text ?? []).filter((section) => section.trim().length > 0),
  ]
    .filter(Boolean)
    .join('\n\n')
  const referenceImages = (referenceContext?.images ?? [])
    .map((image) => toArkImageInput(image))
    .filter((value): value is string => Boolean(value))

  const endpoint = `${service.baseUrl.replace(/\/$/, '')}/images/generations`
  const response = await fetch(endpoint, {
    method: 'POST',
    signal: abortSignal,
    headers: {
      Authorization: `Bearer ${service.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(
      buildArkImageRequestBody({
        providerModel,
        prompt: promptWithReferenceText,
        aspectRatio,
        referenceImages,
      })
    ),
  })

  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const errorMessage =
      (payload.error as { message?: string } | undefined)?.message ||
      (typeof payload.message === 'string' ? payload.message : undefined) ||
      `Ark image request failed (${response.status})`
    const code = (payload.error as { code?: string } | undefined)?.code
    logger.error('Ark image generation failed', { model, providerModel, status: response.status, code })
    if (/has not activated the model|currently closed or temporarily unavailable/i.test(errorMessage)) {
      throw new Error('该即梦模型未开通或暂不可用，请切换其他图片模型或联系管理员。')
    }
    throw new Error(errorMessage)
  }

  const rawData = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray((payload.data as { data?: unknown[] } | undefined)?.data)
      ? ((payload.data as { data?: unknown[] }).data ?? [])
      : []
  const firstResult = rawData[0] as
    | { b64_json?: string; url?: string; revised_prompt?: string }
    | undefined

  if (!firstResult) {
    throw new Error('Image provider returned no image result')
  }

  if (firstResult.b64_json) {
    const buffer = Buffer.from(firstResult.b64_json, 'base64')
    const mimeType = getArkImageMimeType(buffer)
    return {
      buffer,
      mimeType,
      provider: 'ark',
      providerModel,
      revisedPrompt: firstResult.revised_prompt,
    }
  }

  if (!firstResult.url) {
    throw new Error('Image provider returned neither b64_json nor url')
  }

  throwIfAborted(abortSignal)
  const imageResponse = await fetch(firstResult.url, { signal: abortSignal })
  if (!imageResponse.ok) {
    throw new Error(`Failed to download generated image (${imageResponse.status})`)
  }

  return {
    buffer: Buffer.from(await imageResponse.arrayBuffer()),
    mimeType: imageResponse.headers.get('content-type') || inferMimeTypeFromUrl(firstResult.url),
    provider: 'ark',
    providerModel,
    revisedPrompt: firstResult.revised_prompt,
  }
}

export async function generateImageWithProvider(
  params: GenerateImageWithProviderInput
): Promise<GeneratedImageProviderResult> {
  if (isGptImage2Model(params.model)) {
    return generateImageWithGeminiCompatible(params)
  }

  const service = await resolveContentServiceForRuntime({ capability: 'image', modelId: params.model })

  if (
    params.model === 'gemini-3.1-flash-image-preview' ||
    params.model === GEMINI_PRO_IMAGE_MODEL ||
    params.model === GEMINI_PRO_IMAGE_PREVIEW_MODEL
  ) {
    try {
      if (service.kind === 'openai-compatible') {
        return await generateImageWithGeminiCompatible(params)
      }
      return await generateImageWithGeminiNative(params)
    } catch (error) {
      if (
        params.model !== GEMINI_PRO_IMAGE_MODEL ||
        (!isModelFallbackError(error) && !isProviderInvalidParametersError(error))
      ) {
        throw error
      }
      logger.warn('Falling back to Gemini 3 Pro Image preview model', {
        model: params.model,
        fallbackModel: GEMINI_PRO_IMAGE_PREVIEW_MODEL,
        reason: error instanceof Error ? error.message : 'Unknown error',
      })
      const fallbackParams: GenerateImageWithProviderInput = {
        ...params,
        model: GEMINI_PRO_IMAGE_PREVIEW_MODEL,
      }
      if (service.kind === 'openai-compatible') {
        return generateImageWithGeminiCompatible(fallbackParams)
      }
      return generateImageWithGeminiNative(fallbackParams)
    }
  }

  return generateImageWithArk(params)
}
