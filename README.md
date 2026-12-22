# 影栈 · 个人图片工具箱

单张静态图片的本地网页编辑器。使用 React、TypeScript、模块 Worker、Rust WASM、@jsquash 和 ONNX Runtime Web。运行镜像只由 Caddy 托管静态文件。应用没有上传接口、后端任务、外部分析脚本或预置工作流。

## GitHub Pages 与子路径

公开仓库 `TerraceCN/image-toolbox` 的 Pages 自定义域为 `img-toolbox.terrace.ink`。站点在域名根路径提供服务，入口资源使用 `/assets/`，Service Worker 注册在 `/sw.js`，作用域为 `/`。

在 Node 24、npm 和 Chrome 环境下运行以下命令。每次构建都会重建 `dist/`。Pages 测试启动临时回环服务器，分别限定在项目子路径和自定义域根路径，不提供模型、跨源隔离头或路径回退。两种 Pages 构建的缓存、模型与草稿按路径区分。常规 `npm run build` 保留本机 Caddy 根路径的存储名称和同源模型挂载能力。

```sh
npm ci --no-audit --no-fund
node tests/model.mjs
npm run build:pages
npm run test:pages
npm run build:domain
npm run test:domain
# 可选，已授权的 SAM 四文件与 BRIA 单文件放入本机 models/ 后再运行
LOCAL_MODELS="$PWD/models" LARGE=1 npm run test:domain
```

从 main 手动运行 Pages 工作流或推送新提交，先验证 `/image-toolbox/` 兼容性，再构建并验证根路径，只上传后者。请单独核对部署步骤、域名解析、HTTPS 和实际页面加载情况。`.github/workflows/pages.yml` 固定 Actions 提交和 Node 版本，构建仅可读源码，部署仅有 Pages 写入和 OIDC 权限。未启用 Pages 时，自动推送跳过任务以免消耗运行额度，手动触发仍可单独构建和测试。仅发布 `dist/`，不含源码映射、用户图片、模型或测试输出。公开网页的客户端脚本、字体、WASM 等都可下载。

在支持 WebGPU 的浏览器打开 HTTPS 站点，从「模型管理」按需下载 SAM 或 BRIA RMBG-2.0 的 FP16 权重，或导入已获授权的本地文件。RMBG 仅限非商业用途，商用须另获授权。Pages 不探测挂载目录。离线使用前，等待页面缓存安装完成并试用模型，确认显示「已缓存」。同一来源的不同应用路径有独立的存储名称，但同源脚本仍具有访问该来源的权限。

本轮在 Chrome 159 的独立浏览器上下文用合成图完成验证。

- 两种 Pages 路径各缓存 28 项，含 11 个 WASM、两套中文字体及许可。Service Worker 的作用域与更新清理都限于当前应用，保留了模拟的同源其他路径及本机缓存。未检测到越界请求、模型下载或图片上传。
- 原图首帧、方向校正、迟到结果、取消重试、水印连续调参、PNG 与预览 RGB 一致性（含 4096 × 3072）、五种格式下载及断网刷新导出通过。常规测试通过占位文件检验导入与持久化，不执行 AI 推理。
- 可选本机测试实际导入 SAM 和 BRIA，在断网后通过 Worker 加载推理代码及运行时，512 × 512 合成圆图中心与角落的 Alpha 均分别为 255 和 0。测试启动 Chrome 时加了 WebGPU 参数，不代表全部浏览器或真实照片效果。
- 根路径通过独立 Docker/Caddy 容器的预览、五格式回读和离线导出验证。Rust 内核 31 项 Node 测试通过。发布内核源自 `2dea29b7`，仅重映射编译诊断中的本机路径，核验说明见 [WASM 文档](wasm/README.md)。打包时也将依赖的 PNG WASM 中的编译者目录等长替换，并检查静态文件类型、路径和来源映射。

## 本机启动

本机调试使用原生 Caddy 2、Node.js 24 和 npm。在项目根目录运行以下命令，访问 `http://127.0.0.1:8791/`。首次安装依赖执行 `npm ci`。已授权的模型可放在 `models/`，按文件名只读提供。修改前端后重新执行 `npm run build`。若浏览器仍显示上版，请关闭旧页面后重新打开。

```sh
npm run build
mkdir -p scratch
awk '
  /admin off/ { print; print " persist_config off"; next }
  /^:80 / { print "http://127.0.0.1:8791 {"; print " bind 127.0.0.1"; next }
  /root [*] \/srv/ {
    print " root * dist"
    print " @models path /models/model_fp16.onnx /models/vision_encoder_fp16.onnx /models/vision_encoder_fp16.onnx_data /models/prompt_encoder_mask_decoder_fp16.onnx /models/prompt_encoder_mask_decoder_fp16.onnx_data /models/model.onnx /models/model.onnx_data /models/vision_encoder.onnx /models/vision_encoder.onnx_data /models/prompt_encoder_mask_decoder.onnx /models/prompt_encoder_mask_decoder.onnx_data"
    print " root @models ."
    next
  }
  { print }
' Caddyfile > scratch/Caddyfile.local
caddy run --config scratch/Caddyfile.local --adapter caddyfile
```

本机配置继承原有响应头，关闭管理接口，仅绑定回环地址。切换到 Pages 构建前请停止以上前台进程，避免将其他版本的 `dist/` 用作本机预览。Docker 交付配置仍保留，镜像构建上下文排除权重、测试样本和本机依赖。依赖锁定在 `package-lock.json`。预编译 Rust 内核在 `wasm/image_core.wasm`，重编译说明见 `wasm/build.sh`。正常构建无需 Rust。

## 使用

底栏最右侧的盾牌在打开图片前后都可用。鼠标悬停或按 Tab 聚焦可查看「本机处理，图片不会上传」，移开或失焦即收起。触屏轻点查看，再点一次或点外部收起。提示展开时，Esc 优先关闭提示。

1. 点击打开、拖入一张静态图或粘贴剪贴板图片。切换文件沿用当前工作流。只会在内存中保留正在处理的原图，关闭页面后需重新选择原图。
2. 左侧工具箱按用途分层。文件夹单击只切换展开，具体工具会追加一个独立节点。上下方向键在可用行之间移动，左右键收起、回到父级或展开，Enter 执行。窄屏通过顶栏下的工具箱打开同一棵树。展开状态保存在当前浏览器。
3. 右侧节点从上到下执行，可以拖排、上下移动、在节点上方或下方插入、旁路、折叠、复制、改名、删除和重置参数。旁路保留参数。上游几何变化会清除受影响的下游笔迹、框点和导入蒙版，并提示。替换已打开的图片也会清除这些选区。载入保存的流程会按参数恢复选区，请确认基准图片匹配。
4. 顶部切换原图、节点前、节点后和最终效果。滚轮以指针为中心缩放，空格拖动平移，0 适应，1 原尺寸，O 对比原图。快捷键面板可通过问号查看。撤销保留最近 60 次节点修改，连续输入会合并。
5. 裁剪在节点前画面拖框，选择水平或垂直调平后沿参考边拖线。可输入像素、比例、角度，选择构图线或自动裁边。查看裁剪结果会回到最终预览。旋转翻转、九宫格画布扩边、按百分比或像素缩放、DPI 及打印重采样各有独立节点。
6. 文字水印支持多行、粗斜体、字号、颜色及 `{name}`、`{date}`、`{width}`、`{height}`。日期取打开文件时的本机日期。自带两套中文字体，可导入兼容的 TTF/OTF。单个文字水印可拖动定位。选「满屏」或「交错」后以画布中心为基准自动铺满，交错模式的奇数行沿文字方向偏移半个横向步距，拖动画布只平移视图，切回「单个」恢复原坐标。横间距沿文字行，纵间距垂直于文字行，均指旋转前排版框之间的净距，可为零，整组随文字旋转。字号和间距使用节点输入图的像素，预览缩放不改变导出。图片水印单独选择素材，缩放为倍数，可拖动定位。
7. 绿幕、蓝幕或吸管取色可配合容差和去溢色。AI 和色相节点可追加笔迹并做羽化、平滑、收缩扩展和反转。手绘蒙版节点可导入同尺寸灰度或透明蒙版。各抠图节点可预览当前透明度并导出灰度 PNG。背景节点支持透明、纯色、渐变、图片或模糊，放在抠图之后。
8. 在工作流面板保存、另存、加载或删除个人流程。草稿、资源和已保存流程在当前站点的 IndexedDB。JSON v1 存节点参数及本机资源标识，跨浏览器请用 ZIP 资源包，内含 workflow.json 和所引用的图片、蒙版、自定义字体。原图、模型权重均不打包。分享前自行检查资源授权和可能包含的个人信息。清除站点数据前请先导出。删除流程不会删除可能被历史操作或其他流程引用的资源。
9. 右上角导出最终效果，选中节点工具条的下载按钮仅导出到该节点。导出预览使用实际编码所得文件。目标 KB 在有损模式下通过质量搜索逼近，无法满足时提示。EXIF 节点可查看、写入或删除字段，隐私清理后再应用本节点手动设置的字段。彻底移除 EXIF 请关闭导出元数据。

## 节点状态与修复

每个节点用独立 ID 关联执行结果。出错时，名称变红并在下方显示原因，折叠后仍可见。详细错误可在提示区或悬停原因时查看。旁路后保留参数，重新启用时再检查。缺少图片水印素材时，选中该节点并选择素材即可恢复。解码或导出编码失败只在全局提示。

SAM 的虚线选区与指针图标在工具箱、节点、属性和模型管理中一致。即使未开图或上游失败，已启用的 SAM 与 RMBG 也会分别检查下表的必需文件。点节点下方「管理」可查看缺少的文件、下载 FP16 或导入，补齐挂载后点「重新检查」。SAM 显示「等待点选」时可在画布上点选或框选。

- 「已缓存」表示必需文件在此浏览器中都有非空文件记录。状态检查只看 Blob 元信息，文件内容和模型兼容性在执行时验证。
- 本机仅对未缓存文件发送同源 HEAD，拒绝 HTML 回退页和空文件。缓存和挂载可混用。网络、权限或存储异常时会提示状态未知。Pages 不探测挂载目录。
- 首次实际推理才读入权重。移除缓存不会删除挂载文件。再次推理时，仍在挂载目录的文件可能重新缓存。

两套 Pages 回归均包含节点状态测试。也可在本机启动带只读挂载的 Caddy 后执行以下命令。测试使用独立 Chrome 上下文和合成图，模拟响应仅作用于测试浏览器。默认导入非空占位文件检查状态，不执行模型。可选用已获授权的本机文件验证真实导入。

```sh
node tests/node-status.mjs --mounted
node tests/node-status.mjs --simulate
LOCAL_MODELS="$PWD/models" SHOTS=out/node-status/check node tests/node-status.mjs --simulate
```

## 原图首帧与连续预览

保留工作流开图或切换图片时，方向校正后的解码图会先显示，底栏标出原图预览、当前处理步骤和取消入口。这时可缩放和平移。完成后显示当前选择的节点前、节点后或最终效果，手选原图会保持。导出独立按当前工作流全分辨率执行，编码完成前不能下载。失败或取消后可重试。

连续调整水印时，主线程最多保留一个执行请求和一个最新待处理请求，同一水印的中间帧持续更新，松手后收敛到精确参数。画布与导出均使用原分辨率。空闲时只有启用了 AI 节点的工作流跨图复用 Worker 和模型会话，换图清除前图数据。其余情况换图会终止旧 Worker。节点缓存优先保留最近的 AI 输出，图片素材和导入字体分别最多另存一项。

可用 `node tests/preview-regression.mjs` 验证方向、过期消息、取消、失败、最新参数导出与 RGB 一致性，加 `LARGE=1` 覆盖大图。

## 格式与边界

| 格式 | 编码设置 | 输出元数据 |
| --- | --- | --- |
| JPEG | 有损质量、目标大小、透明底色 | EXIF、DPI、ICC |
| PNG | 无损，压缩 0–9，默认 6，透明 | EXIF、DPI、ICC |
| WebP | 有损质量或无损，透明 | EXIF、DPI、ICC |
| AVIF | 有损质量或无损，透明 | 当前编解码器不写 EXIF、DPI、ICC |
| BMP | 不压缩，透明底色 | 可保留 DPI，不写 EXIF、ICC |

- 内部使用 8 位 RGBA。支持常见静态图，拒绝动画、多图和 RLE BMP。保护 ICC 指在支持的容器内保留原配置文件字节，未实现全流程色彩管理或 HDR。方向在解码时物理校正，移除已应用的 Orientation，已有 EXIF 像素尺寸随导出更新。支持的 EXIF 字段以 `wasm/core/src/exif.rs` 字段表为准。
- 预览与导出共用全分辨率节点处理链，画布适应缩放只影响显示。Worker 根据未变的上游参数复用输出，缓存最多 32 帧及 144 MiB。每个编辑帧上限 2400 万像素、单边 16384 px，输入文件不超过 120 MiB。像素检查在解码后执行，解码器、原图、临时帧、GPU 和模型额外占内存，缓存上限不等于进程总内存上限。按 Esc 或点进度区取消会终止 Worker，重试时重新解码。
- 单流程最多 200 个节点。导入流程文件与解包总量上限 150 MiB，JSON 上限 8 MiB，单份素材上传上限 64 MiB。用户字体需包含使用的字形，复杂文字排版和字形回退有限。

## 模型与离线

两个模型独立选择精度，默认「自动」优先整套 FP16。缺件时，只有完整 FP32 套件才能回退。也可以指定精度，指定后不自动回退。精度选择保存在当前浏览器的站点和应用路径下，模型与草稿仍沿用原来的 IndexedDB 和文件键。切换精度、更新缓存或重新检查会重建推理 Worker，避免沿用旧会话或选区特征。

| 模型 | 默认 FP16 | 兼容 FP32 |
| --- | --- | --- |
| SAM 2.1 Tiny | `vision_encoder_fp16.onnx`、`vision_encoder_fp16.onnx_data`、`prompt_encoder_mask_decoder_fp16.onnx`、`prompt_encoder_mask_decoder_fp16.onnx_data`，合计 78,004,244 字节 | `vision_encoder.onnx`、`vision_encoder.onnx_data`、`prompt_encoder_mask_decoder.onnx`、`prompt_encoder_mask_decoder.onnx_data` |
| BRIA RMBG-2.0 | `model_fp16.onnx`，513,576,499 字节 | `model.onnx`，官方单文件无需其他文件。使用带外部参数的旧版时需同时导入配套的 `model.onnx_data` |

- [SAM ONNX 来源](https://huggingface.co/onnx-community/sam2.1-hiera-tiny-ONNX/tree/b9034919d2d898944252ac8984061e0efa48ed21/onnx) 为 ONNX Community 转换的 Meta SAM 2.1 Tiny，采用 [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)。SAM 从 `https://img-toolbox-cdn.terrace.ink/sam-b9034919-fp16/` 获取四个原始文件。
- [BRIA AI 的 RMBG-2.0](https://huggingface.co/briaai/RMBG-2.0) 采用 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)，仅限非商业用途，商业使用须另获 BRIA 授权。FP16 是[指定版本的原始 ONNX 文件](https://huggingface.co/briaai/RMBG-2.0/tree/6a88d6a65119856a743be87ec1e6bee6f08e1f93/onnx)。下载前可查看[署名与分片清单](https://img-toolbox-cdn.terrace.ink/rmbg-6a88d6a6-fp16/NOTICE.md)和[许可全文](https://img-toolbox-cdn.terrace.ink/rmbg-6a88d6a6-fp16/LICENSE.txt)。推理时仅在内存中清除不兼容的形状注解，并将四输入求和改为等价的逐次相加，缓存保留原始字节。
- 只有点击相应模型的「下载模型」「重新下载」或「重试下载」才会从镜像读取权重。打开页面、重新检查、推理和离线重载都不会自动下载。下载不发送凭据或来源页面地址，不跟随重定向。
- RMBG 从 `https://img-toolbox-cdn.terrace.ink/rmbg-6a88d6a6-fp16/` 顺序获取 `model_fp16.onnx.part01` 至 `.part06`。前五片各 94,371,840 字节，末片 41,717,299 字节。每片校验长度和 SHA-256 后按顺序拼接，整包须为 513,576,499 字节，SHA-256 为 `9dc47db40d113090ba5d7a13d8fcfd9ee4eda510ce92613219b2fe19da4746f6`。最终只缓存完整的 `model_fp16.onnx`。
- 进度条显示累计字节。某片失败时，在当前模型管理窗口点击重试可复用前面已校验的分片。取消、关闭、重新检查、改为导入或下载其他模型会丢弃临时分片。整包校验失败后需从第一片重试。手动导入 RMBG 时请选择完整原文件。
- 手动导入支持一次选择多个文件。仅导入来源可信、版本一致、名称与上表一致的文件。FP16 每个文件按 [内置清单](src/modelCatalog.ts) 校验字节长度与 SHA-256，导入和下载在整批验证成功后用一个 IndexedDB 事务提交。关闭窗口或取消下载、校验失败、空间不足均保留原有缓存。失败后可重试或补充导入。旧版 FP32 允许不同发行版本，保留原文件名及非空检查，兼容性需实际加载验证。
- 同精度的浏览器缓存优先于本机挂载。推理首次读取 FP16 时会复核摘要，错误时可重新获取文件，或移除损坏的缓存再检查挂载。两个模型均需要 WebGPU，部分运算可由 ONNX Runtime 在 CPU 上执行。浏览器需要为权重、推理图和中间数据预留足够内存。

生产 Service Worker 缓存页面、脚本、字体和 WASM。首次完整加载且模型成功推理后，刷新可脱网编辑和导出，已缓存权重可脱网推理。隐私模式、配额不足或清理浏览器数据都可能导致缓存失效。浏览器存储按来源隔离，localhost 和 127.0.0.1 分开保存。

Caddyfile 设置 WASM MIME、COOP/COEP，CSP 仅为模型下载额外允许两个模型共用的镜像域名。本机 localhost 或 127.0.0.1 可使用安全上下文。其他地址需配置带可信证书的 HTTPS 反向代理，保留跨源隔离头，保持资源和模型同源。Pages 支持自定义域根路径和项目子路径构建，推理采用单线程 WASM 配合 WebGPU，不依赖自定义隔离响应头。

### 模型管理回归

本机测试使用独立 Chrome 上下文及合成图。先按上文启动原生 Caddy 并备好相应文件，保持 `RMBG_PAGES` 未设置。以下回环浏览器测试屏蔽外网，模拟镜像通过拦截请求读取本机文件。RMBG 用 Chrome 的 File 切片流提供各片实际字节，模拟下载时屏蔽本机挂载。结果保存在 `out/rmbg-download/mock/`，其他模型管理测试默认输出到 `out/model-manager/`。

```sh
node tests/inference.mjs               # 核对本机十个文件和 BRIA 兼容处理
node tests/model-download.mjs mock     # 用本机文件模拟 SAM 下载、校验失败、重试及缓存修复
node tests/model-download.mjs legacy   # FP32 回退、精度切换与离线换图
node tests/rmbg.mjs --mock            # 模拟分片、取消、损坏、续传、旧缓存保护与离线透明导出
node tests/rmbg.mjs                   # 本机只读挂载、缓存重载及真实推理
RMBG_IMPORT=1 node tests/rmbg.mjs      # 本机授权导入、离线换图与透明导出
```

以下命令会访问公网，计费网络下不要运行。两项 SAM 实测各请求约 74.4 MiB 的权重，正式站还会加载页面资源。正式站测试前在本机运行 `npm run build:domain` 核对入口与离线缓存版本。

```sh
node tests/model-download.mjs local    # 本机站点，屏蔽挂载，真实 SAM 镜像
node tests/model-download.mjs live     # 正式站，真实 SAM 镜像
RMBG_PAGES=1 node tests/rmbg.mjs       # 正式站，授权本地导入
```

## 构建和验证

以下浏览器用例使用本机 Chrome 和 Playwright，需先启动上述原生 Caddy 服务。可用 URL 环境变量替换服务地址。图像由 tests/fixtures.mjs 在本地生成，不依赖用户照片。

```sh
node tests/model.mjs
node tests/png-compression.mjs
node tests/watermark.mjs
node tests/rmbg.mjs
node wasm/tests/node.test.mjs
node tests/tree.mjs
node tests/workflows.mjs
node tests/extra.mjs
SAM=1 npm test
node tests/gpu.mjs
```

普通 `npm test` 跳过 SAM。单独的 GPU 测试需要项目 models/ 中的完整 SAM 文件。生产端到端和 GPU 用例通过 Chrome 启动参数启用 WebGPU，在本机 Apple Metal 上验证。应用本身不会修改浏览器设置。内核用例中的独立字体和 ICC 参考文件使用 macOS 系统资源。窄屏验证使用 390 × 844 Chrome 模拟视口，未覆盖物理手机、Safari 或 Firefox。

字体来自 Google Fonts 的 ofl/notosanssc 与 ofl/notoserifsc，使用 fontTools 固化 wght=400，OFL 授权文本随字体保存在 src/fonts 并复制到生产 assets。流程接口见 WASM_API.md。模型权重不在仓库中。
