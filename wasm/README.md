# 影栈 · 浏览器端 WASM 图像处理核心（wasm/）

实现根目录 `WASM_API.md` 约定的全部接口，供 Vite ES module Worker 直接 `import`：

```ts
import { decode, apply, encode, readMask, writeMask, alpha } from '../wasm'
```

- 单张静态图、浏览器本地离线运行、无服务端、不依赖 DOM；可在 Web Worker 中运行。
- 所有像素处理、文字排版与水印合成、BMP 编解码、EXIF 读写与隐私清理、PNG 压缩级别
  （0..9，IDAT 解压与重压）均在 Rust 编译的 `image_core.wasm` 中执行；JPEG / PNG / WebP /
  AVIF 像素编解码复用已安装的 `@jsquash/*` WASM 编解码器。产品路径不使用 fflate 做 PNG 重压。
- 不修改输入帧与输入缓冲区；未改变像素的操作（如 `background transparent`）返回对象共享原数据。

## 目录与产物

| 路径 | 说明 |
|---|---|
| `index.ts` | 类型与 6 个导出函数的 TS 适配层（唯一入口，无新 npm 依赖） |
| `core/src/*.rs` | Rust 内核：`pixels`（几何/重采样/合成/模糊，合成快路径）、`mask`（蒙版/色度/灰度 PNG）、`text`（ab_glyph 排版+水印网格+变换快路径）、`cache`（水印字体解析/alpha 精灵缓存，有上限可失效）、`bmp`、`exif`（TIFF/容器）、`png`（IDAT 重压）、`lib.rs` 导出 |
| `core/Cargo.toml`, `core/Cargo.lock` | 仅依赖 `ab_glyph =0.2.33`、`miniz_oxide =0.8.9`（纯 Rust，无网络运行时依赖） |
| `image_core.wasm` | 预构建内核（已提交，Vite/Docker 构建无需 Rust） |
| `build.sh` | 重建脚本：`bash wasm/build.sh` |
| `tests/node.test.mjs` | Node 24 直接导入 `index.ts` 的 22 项测试（含 sharp / exifr 独立复核） |
| `tests/browser.test.mjs` + `tests/harness/` | Vite 生产构建 + Chrome 真实 module Worker 全链路测试 |
| `tests/preinit.mjs` | 仅 Node 测试用：给 `@jsquash` 注入 wasm 字节（Node 的 fetch 不支持 file://） |

原始内核：`wasm/image_core.wasm`，417,717 字节，SHA256
`2dea29b7bd8c53e9ae01d141b158199b222bc9528976ed24d98cd9b99d7b5c95`（适配层 `wasm/index.ts` SHA256
`04ebd87d4132aa9159c72923e7b3d8d147f4f84a81c9eeb25adf46691f41439c`）。

仓库发布版使用 Rust 1.98.1 以 `--remap-path-prefix` 重建，SHA-256 为
`639fe3426a80d9206c25b805660a118fb253d168961b52635f3105513ffcfc68`。
与上面的原件逐字节对照，仅 16 处诊断信息的主目录前缀替换为等长的 `/build/image-tools`，代码和文件长度不变。

## 构建

- 需要：`rustc/cargo`（1.85+）与 `wasm32-unknown-unknown` target。首次构建会拉取上述两个 crate，
  之后有本地缓存即可离线；`CARGO_TARGET_DIR` 默认放在系统临时目录，不污染工作区。
- `bash wasm/build.sh` → 覆盖 `wasm/image_core.wasm`。
- 预构建产物随仓库提交：Docker / Vite 生产构建**不需要**运行 build.sh，也不需要新增根依赖。
  Vite 通过 `new URL('./image_core.wasm', import.meta.url)` 与 `@jsquash` 包内的 `new URL('*.wasm', import.meta.url)`
  自动把 wasm 作为静态资源打包（`worker.format: 'es'` 下已实测）。

## 执行路径（各功能实际在哪里跑）

| 功能 | 执行位置 |
|---|---|
| decode/encode 像素解码与编码（JPEG/PNG/WebP/AVIF） | `@jsquash/{jpeg,png,webp,avif}` WASM |
| BMP 解码/编码（24/32 位 BI_RGB、16/32 位 BI_BITFIELDS、8 位调色板→RGBA；写出 24 位） | Rust WASM `bmp.rs` |
| 方向校正（EXIF Orientation 2..8）、crop/rotate/canvas/resize/dpi 重采样、背景、chroma、蒙版、合成、模糊 | Rust WASM `pixels.rs` / `mask.rs` |
| 文字排版（中文/多行/加粗/斜体/角度）与水印合成（single/tile/stagger，文字与图片） | Rust WASM `text.rs` + `cache.rs`（ab_glyph 轮廓栅格化，字体解析与 alpha 精灵缓存，稀疏行合成与变换快路径，无 OffscreenCanvas 依赖） |
| EXIF：TIFF 解析、可读字段映射、set/remove/privacy、编码前 finalize、DPI 写入 | Rust WASM `exif.rs` |
| EXIF/ICC 容器段提取与嵌入（JPEG APP1/APP2、PNG eXIf/iCCP/pHYs、WebP EXIF/ICCP/VP8X、BMP DPI） | Rust WASM `exif.rs` |
| ICC（含 PNG iCCP zlib 压缩/解压） | Rust WASM `exif.rs`（miniz_oxide） |
| PNG 压缩级别 0..9（IDAT 合并/解压/重压/重建） | Rust WASM `png.rs`（miniz_oxide；多 IDAT 合并、按 IHDR 精确限量解压、0=stored 原始块 / 6=默认 / 9=最高） |
| 蒙版 PNG 导出（单通道灰度） | Rust WASM `mask.rs` |
| 动画检测与格式识别、参数校验、中文错误消息 | TS `index.ts`（错误消息可由内核 OUT 缓冲区给出） |
| 字体资源 | 由前端通过 `assets.font`（ArrayBuffer，TTF/OTF/TTC）传入；内核不联网、不读系统字体 |

## 接口语义与默认值

- 所有坐标/尺寸为输入图绝对像素，左上原点，角度单位为度、顺时针为正；颜色 `#rrggbb`（兼容 `#rgb`）或 `transparent`。
- 预算：单边 ≤ 32767、总像素 ≤ 6400 万（前端还有更严的 24M 像素 guard）。超限或不支持参数抛中文 `Error`。
- `decode(file)`：按魔数识别 JPEG/PNG/WebP/AVIF/BMP；拒绝动画（APNG `acTL`、动态 WebP `VP8X.anim/ANIM`、AVIF `avis` 品牌）；GIF 等报「不支持的图片格式」。
  - EXIF 解析失败/损坏时降级为空 meta（不阻断解码），ICC 仍尽量提取；坏样本不会导致 WASM panic。
  - 按 EXIF Orientation 物理旋转/翻转像素后**移除** Orientation（像素已转正，导出不再残留、不会二次旋转）。
  - `dpi`：EXIF `XResolution/ResolutionUnit` 优先，其次容器（JPEG JFIF、PNG pHYs、BMP ppm），默认 72。
  - `extra`：`{ format, exif?: Uint8Array(TIFF), icc?: Uint8Array }`。
- `apply(frame, type, p, assets)`：所有 type 均返回新 Frame（不改输入）。
  - `crop {x,y,width,height,angle,trim}`：先绕输入中心旋转（画布不变、外溢透明），再按矩形裁剪（越界透明）；`trim:true` 忽略矩形，去掉透明（alpha≤8）或四角同色（容差 16/通道）边缘；全部为背景时抛「自动裁剪后没有剩余内容」。
  - `rotate {angle,flipX,flipY}`：先翻转（flipX 水平/左右镜像，flipY 垂直/上下镜像）后旋转，90° 倍数整数精确，其余角度双线性并自动扩大画布 `ceil(w|cos|+h|sin|)`。
  - `canvas {width,height,anchor,fill}`：anchor 0..8 九宫格（行优先），原图 source-over 到新画布（超界裁掉）。
  - `resize {width,height,method}`：`nearest`（像素中心取整）、`bilinear`（2×2）、`lanczos`（Lanczos3，缩小按比例扩核抗锯齿）；在 premultiplied 空间采样，透明边缘不产生黑边。
  - `dpi {dpi,width?,height?}`：无尺寸只改 DPI（同步 meta/EXIF 的 XResolution/YResolution/ResolutionUnit=2）；有则先 Lanczos 重采样；只给一边抛错。
  - `watermark`：见下节。
  - `chroma {color,tolerance,spill,feather,smooth,expand,invert,strokes}`：RGB 欧氏距离阈值 `tolerance/100 * 441.67` 抠透明；`spill` 对距阈值 0.35×max 范围内的保留像素按接近度向亮度去饱和；随后走与 mask 相同的蒙版管线；输出 alpha = 原 alpha × 蒙版。
  - `mask {feather,smooth,expand,invert,strokes}`：有 `assets.mask` 用它（尺寸须与图像一致），否则以原图 alpha 为底；管线顺序 **笔刷 → 收扩 → 平滑 → 反相 → 羽化**；输出 alpha = 最终蒙版（RGB 不变）。
    - `strokes`: `{add,radius,points:[[x,y]...]}[]`，沿折线以圆形抗锯齿笔刷叠加/擦除。
    - `expand`: 有符号像素（>0 膨胀、<0 收缩），欧氏距离变换 + 1px 抗锯齿边。
    - `smooth`: 半径 r 高斯模糊后按 128 阈值 tanh 再锐化（去毛刺、不把边缘羽化变宽）。
    - `feather`: 半径 r 高斯模糊（r 即 sigma，像素）。
  - `background {mode,color,color2,angle,blur}`：`transparent` 原样（共享数据）；`solid`/`gradient`（angle 0 左→右，顺时针）；`image`（assets.image 等比覆盖居中裁切）；`blur`（原图 premultiplied 高斯模糊作底，再叠原图；blur 0..512）。
  - `exif {set,remove,privacy}`：顺序 隐私清理 → remove → set；`remove` 支持字段名及 `"GPS"`（整块 GPS）；`set` 接受字段表 + 别名 `ISO`→`ISOSpeedRatings`；未知字段/非法值抛中文错；结果更新 `meta/dpi/extra.exif`（meta 为空则删除 extra.exif）。
- `encode(frame, opts)`：`quality` 1..100、`compression` 0..9（PNG）、`lossless`（WebP/AVIF）、`fill`（JPEG/BMP 透明压平底色，默认 #ffffff；`transparent` 按白底）、`metadata`（EXIF+DPI）、`icc`。

### 各格式限制与选项映射

| 格式 | 编码器 | quality | compression | lossless | fill | metadata / DPI | icc |
|---|---|---|---|---|---|---|---|
| jpeg | @jsquash/jpeg (mozjpeg) 4:2:0 | ✓ | — | — | ✓ 压平 | APP1 Exif + 改 JFIF 密度 | APP2 ICC_PROFILE（多段） |
| png | @jsquash/png + fflate 重压 IDAT | — | ✓ 0..9（zlib 级别） | — | — | eXIf + pHYs | iCCP（zlib） |
| webp | @jsquash/webp（无损加 `exact:1`） | ✓ | — | ✓（无损逐像素含透明区） | — | EXIF 块（含 DPI）；容器无独立 DPI 字段 | ICCP + VP8X 标志 |
| avif | @jsquash/avif | ✓ | — | ✓ | — | **不嵌入**（编码器限制，见缺口） | **不嵌入** |
| bmp | Rust 24 位 BI_RGB | — | — | — | ✓ 压平 | 无 EXIF；`metadata` 控制头内 ppm DPI | 不嵌入 |

- 编码前对已知 EXIF 字段以 `frame.meta` 为准（未知原始标签保留），`PixelXDimension/PixelYDimension` 若存在则更新为输出尺寸；缩略图 IFD1 不保留。
- AVIF 的 `metadata/icc` 开关当前不生效（不报错）；需要保留 EXIF/ICC 时请导出 JPEG/PNG/WebP。
- WebP 的 DPI 只经 EXIF 携带（`metadata:false` 时无 DPI）。
- `decode` 能读取 @jsquash 编解码器支持的所有 JPEG/PNG/WebP/AVIF 变体（含 16 位 PNG 解码路径在 jsquash 内）；AVIF 仅支持 `avif/avis` 品牌（HEIC 不在本工具范围）。

### 可编辑 EXIF 字段名（`set`/`remove`/`meta` 的键）

- IFD0：`ImageDescription` `Make` `Model` `Orientation` `XResolution` `YResolution` `ResolutionUnit` `Software` `DateTime` `Artist` `HostComputer` `Copyright` `XPTitle` `XPComment` `XPAuthor` `XPKeywords` `XPSubject`
- Exif：`ExifVersion` `DateTimeOriginal` `DateTimeDigitized` `OffsetTime` `OffsetTimeOriginal` `OffsetTimeDigitized` `ExposureTime` `FNumber` `ExposureProgram` `ISOSpeedRatings`(别名 `ISO`) `ShutterSpeedValue` `ApertureValue` `ExposureBiasValue` `MeteringMode` `LightSource` `Flash` `FocalLength` `UserComment` `SubSecTime` `SubSecTimeOriginal` `SubSecTimeDigitized` `ColorSpace` `PixelXDimension` `PixelYDimension` `ExposureMode` `WhiteBalance` `DigitalZoomRatio` `FocalLengthIn35mmFilm` `SceneCaptureType` `ImageUniqueID` `CameraOwnerName` `BodySerialNumber` `LensMake` `LensModel` `LensSerialNumber`
- GPS：`GPSLatitudeRef` `GPSLatitude` `GPSLongitudeRef` `GPSLongitude` `GPSAltitudeRef` `GPSAltitude` `GPSTimeStamp` `GPSSatellites` `GPSStatus` `GPSMeasureMode` `GPSSpeedRef` `GPSSpeed` `GPSTrackRef` `GPSTrack` `GPSImgDirectionRef` `GPSImgDirection` `GPSMapDatum` `GPSProcessingMethod` `GPSDateStamp` `GPSHPositioningError`
- 取值格式：数值字段用十进制字符串（如 `"2026"`、`"2.8"`），有理数字段也接受 `"1/125"` 分数；`Orientation` 1..8、`GPSLatitude` 十进制度（±90，自动写 Ref N/S 与度分秒）、`GPSLongitude` ±180（E/W）、`GPSAltitude` 米（自动写 Ref 0/1）、`GPSTimeStamp` `HH:MM:SS(.f)`、`UserComment` 任意 Unicode（ASCII 写 `ASCII\0\0\0`，非 ASCII 写 `UNICODE\0`+UTF-16LE）、`XP*` UTF-16LE、`ExifVersion` 4 个 ASCII 字符。`meta` 回读时统一为可读字符串（有理数转十进制、GPS 转十进制度并带符号）。
- **隐私清理 `privacy:true` 删除**：整个 GPS IFD；`ImageDescription` `Make` `Model` `Software` `DateTime` `Artist` `HostComputer` `Copyright` `XPTitle/XPComment/XPAuthor/XPKeywords/XPSubject` `DateTimeOriginal` `DateTimeDigitized` `OffsetTime*` `SubSecTime*` `MakerNote` `UserComment` `ImageUniqueID` `CameraOwnerName` `BodySerialNumber` `LensMake` `LensModel` `LensSerialNumber`（以及缩略图）。保留曝光/镜头光学参数（`ExposureTime` `FNumber` `ISOSpeedRatings` `FocalLength` `ColorSpace` `PixelX/YDimension` 等）与 `ExifVersion`。
- **ICC 规则**：解码时从 JPEG APP2 `ICC_PROFILE`（多段按序号拼接）/ PNG `iCCP`（zlib 解压）/ WebP `ICCP` 提取原样字节存入 `extra.icc`；编码 `icc:true` 时 JPEG 以 APP2 分段（每段 ≤65519 字节、最多 255 段）、PNG 写 `iCCP`（profile 名 "ICC Profile"，zlib 压缩）、WebP 写 `ICCP` 并置 VP8X ICC 标志；`icc:false` 不写。不校验 ICC 内容合法性（按字节原样保存；已用系统 Display P3 配置经 sharp 复核）。AVIF 不支持嵌入。

## PNG 压缩等级（WASM 内 IDAT 重压）

- `encode(..., { format: 'png', compression })`：`@jsquash/png` 先输出 PNG 像素流，随后内核
  `png_recompress`（`core/src/png.rs`）解析块 → 按 IHDR 精确计算解压后字节数（含 Adam7 隔行）
  并限量解压（原始扫描线上限 512MB，防解压炸弹）→ 合并所有 IDAT（含 0 长度块）→ 按
  miniz_oxide 等级 0..9 重压（0=stored 原始块、6=默认、9=最高）→ 在首个 IDAT 位置写回单个
  IDAT；IHDR/iCCP/eXIf/pHYs 等其余块连同 CRC 原样复制。像素、透明度、ICC、EXIF、DPI 不受影响。
- 内存：结果缓冲由内核分配并返回指针（附 len/cap），适配层取视图后立即 `png_free`，不额外
  整块拷贝；峰值内存 ≈ 输入 PNG + 解压扫描线 + max(合并 IDAT, 新 IDAT) + 输出 PNG。
  1600×1200 RGBA 实测编码 + 重压约 0.7s。
- 产品路径（`wasm/index.ts` 与 `src/`）不再 import/使用 fflate 做 PNG 重压，也无 JS 侧
  zlib/crc32 实现；工作流 ZIP 不在本模块范围。

## 文字水印排版约定（`watermark`）

- 文字由 Rust 内核用 ab_glyph 轮廓栅格化：`size` 为 CSS 像素字号（按字体 em 折算 PxScale），支持 `\n` 多行（逐行居中）、`bold`（合成加粗）、`italic`（合成倾斜 12°）、`color`；字形缺失的字符跳过，不做跨字体回退。`scale` 对文字无效。
- 排版框（文字精灵）= 全部墨迹的紧包围盒 + 每边 1px 抗锯齿留边（加粗时再加 bold 像素），中心即墨迹包围盒中心；无多余透明留白。
- `mode:'single'`：以 `x,y` 为精灵中心，绕中心顺时针旋转 `angle`，`opacity` 0..1 乘到 alpha 后 source-over。
- `mode:'tile' | 'stagger'`（满屏文字水印）：
  - **以画布中心为基准**，忽略 `x,y` 等单个定位/偏移/边距参数（仍做有限数校验）。
  - 网格建立在未旋转的文字排版框上：横步距 `stepU = 排版框宽 + gapX`（同一行沿文字方向相邻排版框的净空），纵步距 `stepV = 排版框高 + gapY`（垂直文字行方向的净空）。
  - 整张网格随 `angle` 顺时针绕画布中心旋转；角度不改变、不耦合步距；旋转后的外接框只用于放置/裁切。
  - 将画布四角逆变换到网格坐标系求覆盖范围，补足所有与画布边缘相交的水印并裁切。
  - `stagger` 保留交错：以穿过画布中心的 `j=0` 行为偶数行，奇数行（`j=±1,±3…`）沿文字方向偏移 `stepU/2`。
  - `gapX/gapY` 可为 0（排版框紧贴）；若 `排版框 + 净空 ≤ 0` 抛「水印间距过小」；平铺数量上限 100,000，超限抛中文错。
- 图片水印 `kind:'image'`（`assets.image`）：行为保持不变——`single` 以 `x,y` 为中心、`scale` 为缩放倍数、`angle` 绕中心；`tile/stagger` 以 `x,y` 为起始中心（可负偏移），用旋转缩放后外接框 + `gapX/gapY` 沿屏幕水平/垂直方向向右下步进，`stagger` 奇数行右移半格。

## 水印性能与缓存（实时预览）

针对“调节水印时实时预览延迟”，在保持接口、输出与满屏倾斜网格语义不变的前提下做了内核侧优化（输出与优化前逐字节一致，见验证记录）：

- **减少整帧拷贝**：`watermark` 适配层不再先复制一份 JS 帧再拷入 WASM，而是把输入帧一次性拷入 WASM 内就地合成，再一次性拷回新数组（每帧少一次整帧 JS 拷贝/分配）。
- **字体解析缓存（`cache.rs`）**：字体首次使用时拷入 WASM 并解析一次，得到单调递增、不复用的 `font_id`；同一 `ArrayBuffer` 由适配层 `WeakMap` 命中，新对象在内核内按全部字节精确去重（8 字节步进比较）。上限：最多 3 个字体且合计 ≤ 64MB，LRU 淘汰；淘汰时同步清除其精灵并让旧 `font_id` 报“字体缓存已失效”，适配层收到后自动重注册并重试一次。单字体 > 64MB 直接拒绝。
- **文字 alpha 精灵缓存**：键 = `(font_id, 完整文本字节, 字号 f32 位模式, bold, italic)`，精确匹配、无哈希碰撞；颜色/角度/透明度/位置/间距/缩放不在键内（颜色在命中后重新着色；其余只影响合成阶段），因此拖动角度/透明度/位置/颜色/间距不会重新栅格化；改内容/字号/粗斜体/换字体必然失配重渲染。上限：最多 16 条且 alpha 合计 ≤ 24MB，LRU 淘汰；单个超限精灵不缓存（照常渲染返回）。
- **合成快路径（`pixels.rs`）**：预裁剪到画布范围；源 alpha=255 且 opacity=1 直接拷贝；不透明画布（dst alpha=255）免去 out_a 计算与除法；`a/255` 改用与除法逐位一致的 256 项 f32 表。
- **稀疏行合成**：文字精灵旋转/变换后逐行记录非零 alpha 的列范围，平铺/单点时跳过整行透明与行内透明区（满屏文字大量透明像素，收益最大）。
- **变换快路径（`text.rs`）**：非 90° 倍数的旋转/缩放精灵对内部区域走展开的无边界检查双线性采样（与旧逐像素路径运算顺序逐位一致），完全落在精灵外的像素直接跳过；90° 倍数仍整数精确映射。无新增临时大缓冲。

实测（Node v24 单进程串行，`wasm/scratch` 下同一基准脚本对共享旧产物与候选产物同口径测量，中位数 ms，8 次连续调参；字体 NotoSansSC 10.1MB / NotoSerifSC 14.2MB；单水印=2 行中文 size=w/24 angle=-20 opacity=.7，满屏=「内部资料」size=w/40 gap=80）：

| 场景（中位数 ms） | 1920×1080 (2.1MP) | 3000×2000 (6MP) | 4000×3000 (12MP) | 6000×4000 (24MP) |
|---|---|---|---|---|
| 单水印（旧 → 新） | 3.70 → 2.34 (-37%) | 8.61 → 5.59 (-35%) | 15.48 → 11.73 (-24%) | 33.39 → 23.09 (-31%) |
| 满屏 tile 30° | 7.14 → 3.31 (-54%) | 24.22 → 11.72 (-52%) | 53.29 → 25.76 (-52%) | 117.32 → 54.29 (-54%) |
| 满屏 stagger 45° | 7.34 → 3.47 (-53%) | 24.99 → 11.90 (-52%) | 53.40 → 26.73 (-50%) | 117.98 → 55.78 (-53%) |
| 连续改 angle/opacity/x | 3.49 → 2.26 (-35%) | 8.66 → 5.88 (-32%) | 14.79 → 10.26 (-31%) | 31.11 → 21.79 (-30%) |
| 满屏连续改 gap/angle | 6.00 → 3.01 (-50%) | 20.31 → 10.39 (-49%) | 43.18 → 23.90 (-45%) | 94.62 → 49.83 (-47%) |
| 改内容 | 1.99 → 1.55 (-22%) | 5.13 → 3.87 (-25%) | 9.03 → 7.80 (-14%) | 18.94 → 15.07 (-20%) |
| 改字号 | 3.61 → 2.43 (-33%) | 8.50 → 6.19 (-27%) | 15.99 → 12.52 (-22%) | 33.42 → 23.99 (-28%) |
| 改颜色 | 3.76 → 2.31 (-39%) | 9.08 → 5.94 (-35%) | 16.63 → 11.78 (-29%) | 34.58 → 23.84 (-31%) |
| 换字体 NotoSerif | 3.67 → 2.30 (-37%) | 8.75 → 5.70 (-35%) | 15.91 → 10.75 (-32%) | 33.47 → 23.03 (-31%) |
| 每次新 ArrayBuffer 同字体 | 4.42 → 3.65 (-17%) | 9.38 → 7.56 (-19%) | 16.78 → 12.55 (-25%) | 35.43 → 25.20 (-29%) |

- 分段证据（24MP 单水印）：字体拷入 0.28ms→缓存命中 0（注册一次 0.32ms，解析+首帧栅格 2.5ms 只在改内容/字号时发生）；精灵缓存命中 0.54ms；变换 14.1→9.9ms（微基准 3 次）；合成+描边 20.1→12.8ms；帧拷入 2.3ms、拷出 6.1ms（不可省的一次进一次出）。24MP 满屏主热点是合成：101.5→42.9ms。
- 内存：24MP（6000×4000，帧 91.6MB）连续测量时内核线性内存高水位约 191MB（≈ 两帧 RGBA 缓冲 + 字体缓存 24.3MB + 临时变换缓冲）；2 个常用字体（NotoSansSC 10.1MB + NotoSerifSC 14.2MB）可同时常驻。字体+精灵缓存上限合计 ≤ 88MB 且 LRU 淘汰。
- 尺寸与预算：实测至 8000×8000（64,000,000 像素 = 内核上限）可完成：单水印 40ms、满屏 114ms；8001×8000、单边 32768、文字精灵 > 32M 像素均按契约抛中文 Error（“图像尺寸超出处理上限”/“文本渲染尺寸超出处理上限”）。前端另有 24M 像素 guard（本工具实际产品上限 6000×4000=24MP）。
- 质量：优化前后输出逐字节一致——101 个水印参数矩阵场景（黄金摘要 `d6eba986a30de533`）以及 4000×3000 / 6000×4000 的 single/tile30/stagger45/single90 场景 `maxDiff=0`。

## 验证记录

环境：macOS arm64，Node v24.12.0，Chrome（Playwright channel=chrome headless），Rust 1.98.1。

- `node wasm/tests/node.test.mjs` → **31/31 通过**（原 22 项 + PNG 迁移 5 项 + 水印性能/缓存 4 项）：
  - 五格式编解码往返、质量/压缩级别效果，输出经 sharp 与 Chromium `createImageBitmap` 复核；WebP 无损加 `exact:1` 后透明区也逐像素一致。
  - EXIF Orientation 2..8（PNG 逐像素验证 + JPEG 近似）、旋转/翻转/裁剪/自动去边/画布九宫格/三种重采样（含 premultiplied 无黑边）、DPI 联动重采样。
  - 中文文字水印（Arial Unicode 测试字体）：单点/多行/加粗/斜体/角度/透明度/平铺/交错/图片水印；满屏网格矩阵见下。
  - 色度抠图/去溢色/羽化/笔刷，蒙版 assets.mask 优先与管线语义，背景 5 模式。
  - EXIF 中文字段、GPS、别名、隐私清理、remove、错误校验，JPEG/PNG/WebP 导出回读 + exifr 独立解析（含 WebP 经 sharp 取出的 EXIF 块）。
  - ICC 解码/嵌入（JPEG 多段 APP2 140KB 合成、PNG iCCP、WebP ICCP）经 sharp `metadata().icc` 逐字节一致；`metadata:false`/`icc:false` 开关。
  - `alpha`/`readMask`（透明取 alpha、不透明取亮度）/`writeMask`（单通道灰度 PNG，sharp 复核 channels=1）。
  - BMP 32 位 alpha / 全零 alpha 视为不透明 / top-down / 8 位调色板 / 16 位 555 位域 / RLE 拒绝。
  - 输入不可变与共享数据约定；APNG/动态 WebP/动态 AVIF 拒绝；GIF/非法参数中文报错。
  - 回归：`scratch/oriented.jpg`（1200×800、Orientation 6、DPI 150、ICC 480B）解码 800×1200，与 sharp 自动方向校正逐像素平均差 0.000（只旋转一次、方向正确），ICC/DPI 保留，导出 JPEG/PNG/WebP 回读无 Orientation、不再二次旋转；损坏 EXIF/非法偏移/垃圾 eXIf/恶意 BMP 头均受控。
  - 满屏文字水印矩阵：画布 400×260 / 260×400 × 角度 {0, 90, 45, -30, 180, -90} 共 12 组，实测步距全部 (58, 63)；越界/错位像素 0；可完整落入画布的中心命中 35/35、27/27、29/29；净空中点全空（58/58、60/60、56/56）；边框内部采样命中 168/168、120/120、220/220、252/252、189/189 等。非等间距互换 (44,8)↔(8,44) 步距差恰 36 且互不耦合（-25°/60°）；3 组多行长/短文本 0°/45° 越界 0、净空全空；零间距铺满无死循环、负间距报错；stagger × {0,45,90,-30} 越界 0 / 净空全空 / 中心全命中；旧 x/y 参数（含负值与极大值）输出逐像素一致。
- `node wasm/tests/browser.test.mjs` → **通过**：Vite 生产构建产出 `image_core-*.wasm` 与 `@jsquash` 各 wasm 资产；Chrome 页面内 ES module Worker 无 DOM 运行；五格式经 Worker 编码 → 页面 `createImageBitmap` 解码 + Worker `decode` 回读；NotoSansSC 字体中文两行水印（`size:36 bold`）与平铺/斜向水印；EXIF 中文导出回读 + sharp/exifr 复核；Display P3 ICC 三格式嵌入经 sharp 复核；chroma→alpha→writeMask→readMask→background→resize→crop→rotate→图片水印→JPEG 全链路；动画 WebP / GIF 错误消息。
- PNG 压缩等级 WASM 迁移专项（并入 node.test.mjs 后共 27 项）：
  - 等级 0 / 默认 / 6 / 9（64×48 RGBA + ICC + EXIF + DPI 300）：体积 l0=13086（≈raw 12336，stored 块）、l6=1444、l9=1440，省略 compression 与 6 逐字节一致；sharp 独立解码（无 ICC 同像素帧 `ensureAlpha().raw()`）逐字节核对像素与透明；带 ICC 输出经 sharp `metadata().icc` 逐字节一致、density=300，exifr 解析 Artist/GPS；内核 decode 回读像素/透明/meta/ICC/DPI 全一致。
  - 多 IDAT（6 块，含 2 个 0 长度块）：内核合并重压为单 IDAT，体积 19591/938/825（0>6≥9），sharp raw 像素/透明、EXIF、DPI 与内核回读一致；带 ICC 多 IDAT 重压后 ICC 逐字节保留；已按 6 压缩输入再以 6 重压字节不变。
  - 畸形输入：非 PNG / 截断 / 缺 IDAT / IDAT 数据损坏 / 超大 IHDR（解压炸弹防护）/ 非法颜色类型均返回中文 Error，不崩溃。
  - 大图：1600×1200 RGBA 透明 PNG 2.93MB，编码+WASM 重压 702ms，sharp raw 与内核 decode 逐字节一致。
  - 静态检查：`wasm/index.ts` 无 fflate 导入、无 zlibSync/unzlibSync/recompressPng/crc32Ts；`src/` 亦无 JS 侧 zlib 解压/重压。
- 水印性能/缓存回归 4 项：101 场景矩阵与优化前基线黄金摘要一致；换字体/内容/字号/粗斜体/颜色/角度/透明度/间距/位置/新缓冲区均无过期输出且无效字体不污染缓存；内核字体 LRU（≤3 个/64MB）与精灵缓存（≤16 条/24MB）淘汰及淘汰后重算/重注册正确；适配层在字体被挤出后自动重注册。另以大图 12MP/24MP 四类水印与旧产物逐字节对比 `maxDiff=0`。
- `./node_modules/.bin/tsc --noEmit` 退出码 0。
- Rust `cargo test`（`wasm/core`）3 项 TIFF/kv/PNG 容器单测通过。

## 已知缺口与限制

1. **AVIF 不嵌入 EXIF/ICC/DPI**：`@jsquash/avif` 仅输出像素，ISOBMFF 元数据复用成本高；`metadata/icc` 对 AVIF 输出不生效（不报错）。
2. **HEIC/HEIF、GIF、TIFF、PSD 等格式不支持**（仅 JPEG/PNG/WebP/AVIF/BMP）；GIF 动画直接拒绝。
3. **文字水印**：无默认字体，必须由前端通过 `assets.font` 提供 TTF/OTF（TTC 取第 0 个字体）；无复杂文本整形（连字/双向/RTL/竖排/字距调整），加粗/斜体为合成效果；字形缺失时跳过该字符（不回退到其他字体）。字体解析与 alpha 精灵按有上限的 LRU 缓存复用（见“水印性能与缓存”）：同一 `ArrayBuffer`（或覆盖整个缓冲区的视图）按输入不可变约定视为同一字体资源；更换字体请传入新的 `ArrayBuffer`/视图（新对象会由内核按全部字节精确去重/注册，不会误用旧字体）。单字体 >64MB 拒绝注册。
4. **BMP**：写出固定 24 位不透明（用 `fill` 压平）；读取不支持 RLE、1/4 位、OS/2 12 字节头、16 位非位域。
5. **PNG 编码**：像素由 `@jsquash/png` 编码为 8 位 RGBA；`compression` 0..9 在 WASM 内核 `png.rs`（miniz_oxide）中重压 IDAT：多 IDAT 输入（含 0 长度块）合并为单个 IDAT，其余块（iCCP/eXIf/pHYs 等）连同 CRC 原样保留；等级 0 为 stored 原始块（体积接近未压缩）、6 为默认、9 为最高压缩；只输出 8 位 RGBA。
6. **EXIF**：写入为小端 TIFF；不保留 IFD1 缩略图与 MakerNote 编辑能力（MakerNote 原样保留除非 privacy/remove）；`ISOSpeedRatings` 以 EXIF 2.2 标签 0x8827 处理（不写 0x8833）；不支持扩展 XMP/IPTC 读写。
7. **WebP**：容器无独立 DPI，DPI 仅经 EXIF 携带；`metadata:false` 时无 DPI。动态 WebP 在解码阶段拒绝。
8. **decode 对 16 位 PNG**：jsquash 解码走 8 位结果（16 位转 8 位，不保留 16 位深度）。
9. **预算**：内核单边 32767 / 6400 万像素；前端另有 24M 像素 guard。
