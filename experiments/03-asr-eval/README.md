# Tacit 内置模型选型实测

**2026-12-03，Apple M5 Pro，macOS 27.2.1。** 日常录音继续用 SenseVoice int8。桌面手动补转若只选一个通用候选，优先 Whisper large-v3-turbo Q5_0。它在背景人声、带噪英语和技术词这三项占优，占用的进程内存也小于 Qwen。普通话单人口述更适合 Qwen3-ASR 0.6B，尤其是允许把中文数字与阿拉伯数字算作同一种写法时。这次只改了实验目录。

## 语音识别

下表数字越低越好。中文按字、英语按词计算替换、删除和插入次数，除以整组参考字数或词数。中文主表将参考和转写统一为简体，并将可解析的中文整数换成阿拉伯数字。英文忽略大小写和标点。每行使用相同的参考稿和音频，结果逐文件记录。

| 场景 | 样本 | SenseVoice int8 | Qwen3-ASR 0.6B | Whisper turbo Q5_0 | Apple SpeechAnalyzer |
|---|---:|---:|---:|---:|---:|
| 普通话原声 | 16 | 7.6% | **5.0%** | 8.8% | 8.5% |
| 普通话加白噪声 | 16 | 8.8% | **5.7%** | 9.0% | 9.2% |
| 普通话叠加另一人说话，只评前景声音 | 16 | 47.1% | 56.4% | **38.7%** | 49.2% |
| 英语原声 | 16 | 6.4% | **5.3%** | 5.6% | 7.0% |
| 英语加白噪声 | 16 | 11.8% | 8.7% | **8.1%** | 13.7% |
| 粤语原声 | 16 | **3.7%** | 4.2% | 6.2% | — |
| 粤语加白噪声 | 16 | **4.9%** | **4.9%** | 11.3% | — |

**写法会改变排名。** 只忽略标点、大小写和空白时，普通话原声的 543 个参考字符中，SenseVoice、Qwen、Whisper、Apple 分别有 41、48、50、46 个编辑差异。统一字形和整数后是 41、27、48、46 个。其中一条日期和数量合计让 Qwen 多算了 12 处字面差异。粤语参考稿主要为繁体，原样比较时 SenseVoice 的差异率为 36.8%，统一后为 3.7%。两种分数分别回答“能否按原写法找到”和“话有没有听对”的一部分，都保留。

**按技术词搜索。** 另用系统 Tingting 声音读 6 句虚构工作用语，每句含一个预先指定的标识符。在最终文字中匹配完整的连续英文词，忽略大小写。SenseVoice 命中 1/6，Qwen 3/6，Whisper 4/6，Apple 0/6。这组是合成语音，只作为检索压力样例。英语原声两份候选只差 1 个词，带白噪声只差 2 个词。

**样本与处理条件。** 从固定版本的 FLEURS 测试集各取 16 条普通话、英语和粤语真人朗读，按音频包顺序取互不重复的句子，评分使用数据集提供的原始参考句。同一条录音生成固定随机种子的白噪声版本，整段信噪比 10 dB。普通话另叠加一条不同句子、不同声音性别标注的录音，截取居中的重叠区间，让主声比干扰声强 6 dB；额外识出的旁人话在此项也计入差异。各变体共享底稿，合计 48 条独立朗读和 6 条合成语音。抢话这一项没有检验两路都转对或说话人标签正确。三种开源引擎自动识别语言，Apple 预先指定普通话或美式英语。这台 Mac 上 Apple 粤语模块没有可用的音频格式，结果留空。 [Google FLEURS，CC BY 4.0](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd)

## 本机处理开销

同一组普通话和英语的原声、白噪声共 64 段，合计 638.76 秒。每段单独启动本地进程，依次运行，墙钟时间含启动、加载、转写和退出。表中的“每分钟”由总处理秒数除以总音频秒数换算。SenseVoice 用项目的四线程 CPU 配置，Qwen 用四线程 CPU / Accelerate，Whisper 用 Metal。峰值 RSS 是操作系统记给识别进程的常驻内存，GPU 和系统后台的全部占用无法用这个数比较。

| 引擎 | 每分钟音频处理时间 | 进程峰值 RSS | 识别器主权重 |
|---|---:|---:|---:|
| SenseVoice int8 | 3.8 秒 | 702 MiB | 239 MB |
| Qwen3-ASR 0.6B | 9.0 秒 | 2,728 MiB | 1.88 GB |
| Whisper large-v3-turbo Q5_0 | 11.1 秒 | 804 MiB | 574 MB |
| Apple SpeechAnalyzer | 1.5 秒 | 系统服务代算 | 系统语言资源 |

**连续补转更接近桌面使用方式。** 单个进程只加载一次模型，依次转写相同的 16 段普通话，共 168.84 秒。Qwen 总耗时 18.23 秒（载入函数 1.75 秒），峰值 2.68 GiB。Whisper 总耗时 15.45 秒（引擎报告载入 0.23 秒），峰值 0.79 GiB。文件缓存已经预热，每个批次测了一次。这里没有测电池耗电、Windows 实机速度或 Android 芯片加速。

## OCR、切段与声纹

- **Mac OCR。** 用项目的 Apple Vision 配置识别 12 行虚构文字，在浅色、深色、1×、2× 四种渲染下共 48 行。要求一行完整命中，保留大小写、空格和标点。中文 16/16，英文 10/16，混排 12/16。语言纠正开关两种设置的完整命中数相同；深色 2× 里出现了相似字符和大小写错误。沿用 Vision，后续有真实漏字时可用同一张失败截图验证替代方案。
- **Windows OCR。** 沿用系统识字定位文字行，再用 PP-OCRv6 small 重读含英文字母的行。项目已有 528 行对照，英文错误率约从 5.9% 降到 0.7%，混排从 7.1% 降到 1.6%。这是已有的 Windows 实测，本轮在 Mac 上复核了选型记录。Android 按现有产品规则只采集必要内容，不增加屏幕 OCR。 [项目规则](../../AGENTS.md)
- **语音前后处理。** Silero VAD 负责切出有说话声的段，3D-Speaker 负责比对声音身份，Android 还用 CED-tiny 过滤音乐。本轮给识别器相同的预切音频，单独选转写模型。这些结果不提供改切段、声纹阈值或音乐分类模型的依据。

## 单独检查轻声短答

在 Apple Silicon Mac 的仓库根目录运行。前两步会准备依赖和测试模型，识别在本机进行。脚本用合成的「好」和人造背景声，不读取录音库。

```sh
sh scripts/fetch-audio-lib.sh
bash ios/prepare.sh
swift build --package-path collector -c release --product ra-audio-worker
lib="$PWD/collector/vendor/sherpa-onnx-v2.0.1-osx-arm64-shared-no-tts-lib/lib"
DYLD_LIBRARY_PATH="$lib" TACIT_SHERPA_DIR="$lib" \
  python3 -B experiments/03-asr-eval/scripts/check_quiet_replies.py \
  collector/.build/release/ra-audio-worker ios/.build/Speech ios/.build/test-reply.wav
```

脚本调用手表录音的桌面处理程序。四档峰值从 −42 到 −66 dBFS，覆盖句首、前后静音和跨过 20 秒分段点的短答。跨界时分别在说完的瞬间和两秒后停止，检查能否一次回听整个字。另用静音、白噪声、三个频率的单音，以及卡在单值或两个采样值间反复跳动的输入检查误报。每段各跑一次没有本人声纹的自动处理和一次手动转写。

通过时 `requests` 为 84，`missed`、`unexpected` 为空，退出码为 0。跨界短答必须完整落在同一条可回听的时间范围内。卡音前后夹着一句轻声的「好」时，必须识别出这个字并保留完整的回听范围。未授权的自动处理不能产出文字。比较运行结果时也要核对测试音频和模型版本。这里测的是固定样本上的回归，不能用来估算真实场景的准确率或手表续航。

## 复现

在本目录运行。原始音频、参考稿、识别出的文本和权重在本机的 `data/`、`out/` 中，Git 忽略这两个目录。对外报告只含样本 ID 和统计。环境为 Apple Silicon、macOS 26 或以上及对应 SDK，另需 Git、CMake、Python 3.10+、ffmpeg。系统语音模块使用本机已有的语言资源。

1. 复用实验 2 的 SenseVoice 模型和 sherpa-onnx v2.0.1。如果没有旧模型，在本目录用 `RA_DATA_DIR="$PWD/data" bun ../../hub/src/cli.ts audio-models` 下载到实验目录。
2. 将两份候选放在下表的位置，核对主权重的 SHA-256。Qwen 同目录放置该版本的 `config.json`、`generation_config.json`、`vocab.json` 和 `merges.txt`。
3. 构建原生运行程序。脚本按提交号取推理代码，编译后清理临时源码。 [Qwen C 实现](https://github.com/antirez/qwen-asr/tree/924694251d9e0f18e5d86bbd06aa3ab5f870002d) · [whisper.cpp v1.8.3](https://github.com/ggml-org/whisper.cpp/tree/2eeeba56e9edd762b4b38467bab96c2517163158)

| 上游版本 | 本地路径 | 主权重 SHA-256 |
|---|---|---|
| [Qwen3-ASR-0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B/tree/5eb144179a02acc5e5ba31e748d22b0cf3e303b0) | `data/models/qwen3-asr-0.6b/model.safetensors` | `79d6cbd4c98c7bbffe9db2edac07f56cd6637d0d5944b27f6c2b8353840323ea` |
| [Whisper Q5_0](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin) | `data/models/whisper/ggml-large-v3-turbo-q5_0.bin` | `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2` |

```sh
sh scripts/build_runners.sh
# 准备新的样本目录。已有本轮数据时可直接复用。
python3 scripts/prepare_samples.py data/fleurs

# 单组复测使用新的输出目录。en-* 用 en_US 和 wer，yue-* 用 zh_HK 和 cer。
python3 scripts/run_model.py qwen data/fleurs/zh-clean \
  --locale zh_CN --unit cer --output out/repeat/qwen/zh-clean
python3 scripts/run_model.py whisper data/fleurs/zh-clean \
  --locale zh_CN --unit cer --output out/repeat/whisper/zh-clean
python3 scripts/compare.py out/repeat/{qwen,whisper}/zh-clean/result.json --output out/repeat/literal.json

# 额外的中文写法复算只读已有结果，不重新运行语音模型。
for model in qwen whisper; do
  dir="out/repeat/$model/zh-clean"
  uv run --no-project --with cn2an==0.5.23 --with opencc-python-reimplemented==0.1.7 \
    python scripts/evaluate.py --references data/fleurs/zh-clean/references --hypotheses "$dir/hypotheses" \
    --timing "$dir/timing.json" --candidate "$model" --fold-chinese --output "$dir/folded.json"
done

# 同一模型常驻，处理一批录音。time -lp 的最大 RSS 单位是字节。
/usr/bin/time -lp out/bin/qwen-batch data/models/qwen3-asr-0.6b data/fleurs/zh-clean/audio/*.wav
/usr/bin/time -lp out/bin/whisper-cli -m data/models/whisper/ggml-large-v3-turbo-q5_0.bin \
  -t 4 -l auto -nt -f data/fleurs/zh-clean/audio/*.wav >/dev/null
out/bin/vision-probe
```
