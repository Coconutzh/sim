# 本地 PDF 文字识别

SIM 优先读取 PDF 原有文本，仅将没有文字层的页面交给本机 Poppler 和 Tesseract。识别不调用托管模型，不产生积分消费。OCR 结果可能有错字，合同、价格等信息需要对照原件。

在运行 SIM 文件解析的 Linux 主机或容器内安装依赖。以 Ubuntu 为例，执行以下命令。

```sh
apt-get install --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng
tesseract --list-langs
```

确认服务用户能运行 `pdftoppm` 和 `tesseract`，语言列表包含 `chi_sim` 和 `eng`。需要写入系统临时目录，解析完成后移除本次临时文件。建议在受资源限制的服务进程中运行并按系统维护计划更新依赖。

每份 PDF 最多识别前 12 个缺少文字层的页面，文件上限 40 MiB，识别总时间预算 45 秒，单个子进程最多 12 秒，每个进程同时处理最多 2 份扫描件。原有文字页不受这些识别上限影响。返回值中的 `metadata.ocrPages` 是成功识别的页码，从 1 开始。无可识别内容、缺少依赖或达到限制时检查 `metadata.warning`。已入库的历史文件需重新解析才会补充文字。
