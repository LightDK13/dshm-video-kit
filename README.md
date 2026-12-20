# Local video reader

一个给 DSH/DSHM 用的本地视频阅读工具：只注册一个 `read_video`，在 DSHM 的 Linux guest 里用 ffmpeg 抽帧，把带时间码的画面作为图片交回当前模型；不要求另配视觉模型或 API key。

## 用法

对模型说：

- “看看这个视频讲了什么：/path/to/video.mp4”
- “第 12 秒发生了什么？”
- “把这段 10-20 秒每个关键画面拆开看”

工具参数：

- `path`（必填）：本地视频路径；相对路径按当前会话工作区解析。
- `mode`：`quick`（默认）返回一张总览图；`detail` 返回单帧，最多 8 个时刻。
- `frames`：采样时刻数（quick 默认 6、上限 12；detail 默认 4、上限 8）。
- `timestamps`：明确的秒数数组；给定后覆盖均匀采样。
- `start` / `end`：采样时间窗（秒）。
- `withSubtitles`：是否附上内嵌文本字幕，默认 true，最多 6000 字符。

## 输出

- 视频时长、分辨率、编码、帧率、是否有音轨、字幕轨。
- quick：一张按行排列的总览图，文本给出每个格子的时间码。detail：逐帧图片和各自的时间码。
- 内嵌文本字幕（subrip/ass/mov_text/webvtt 等）；图片型字幕（PGS 等）不做 OCR。
- 本地帧目录：`<会话工作区>/.dsh-video-kit/videos/<id>/`。

## 本地处理与隐私

- 视频抽帧在 DSHM 的 guest 中用自动下载的静态 ffmpeg 完成；整段视频不上传、不经过本插件之外的服务器。
- 只有抽出的图片会作为对话图片交给当前模型，和平时发图一样。**音频不转写**；如果视频只有声音、没有内嵌文本字幕，本工具无法读取其内容。
- 首次使用会在工作区内下载约 19 MB 的 arm64 静态 ffmpeg（校验 MD5，解出约 50 MB），之后复用。缓存位于 `<会话工作区>/.dsh-video-kit/bin/ffmpeg`。删除该目录后下次会重新下载。
- guest 的系统目录不保证跨应用重启保留；重启后第一次调用会把已缓存的 ffmpeg 复制到 guest 的 `/tmp/dsh-video-kit/ffmpeg`。不需要重新下载。
- 不修改 DSHM 系统层，不需要额外 API key；需要当前会话的模型支持图片输入。

## 限制

- 不是逐帧阅读：quick 只采样有限时刻，很短的动作可能漏掉；用 `timestamps` 或 `detail` 精准看某一刻。
- 长视频请用 `start`/`end` 分段，并传回上一段的总结。
- 只支持本地文件，不接受视频网站 URL。
- 这是读视频工具，不做转码、剪辑、OCR 或语音识别。
- 依赖 DSHM 的 guest shell 通道（`ctx.shell`）；在其他 Host 环境中是否可用取决于 shell 服务。

## 安装

从 GitHub 安装：

```sh
dsh plugin add github:LightDK13/dshm-video-kit#main
```

在 DSHM 上，在 **设置 → 插件** 的安装输入框填入同一个 `github:...` 地址即可；安装后重启应用。插件只注册一个 `read_video` 工具；为了控制工具数量和上下文，不要同时启用其他视频理解插件。
