# 影栈 Worker 与图像内核接口 v1

后端独占 wasm/，从 wasm/index.ts 导出以下类型和函数，供 Vite ES module Worker 直接 import。前端负责 Worker、模型、流程、文件和交互。所有操作按输入图绝对像素，左上原点，右下为 (width,height)，角度单位度，顺时针为正，颜色 #rrggbb 或 transparent，不改输入和缓冲区，返回值可共享未变数据。所有节点可多次串联。超预算或不支持参数等 throw Error(可显示中文消息)。不联网，不依赖 DOM，可用 OffscreenCanvas、FontFace、self.fonts。

```ts
export type Raster = {width:number,height:number,data:Uint8ClampedArray} // RGBA8 straight
export type Frame = Raster & {meta:Record<string,string>, dpi:number, extra?:unknown} // meta 为可读 EXIF 键值，含 Artist、Copyright、ImageDescription 等，extra 保管 ICC/原始元数据等
export type Mask = {width:number,height:number,data:Uint8Array} // 单通道 0透明 255保留
export type Assets = {image?:Raster, mask?:Mask, font?:ArrayBuffer}
export type Format = 'jpeg'|'png'|'webp'|'avif'|'bmp'
export type EncodeOptions = {format:Format,quality:number,compression:number,lossless:boolean,fill:string,metadata:boolean,icc:boolean}
export async function decode(file:Blob):Promise<Frame> // 校正方向，拒绝动画
export async function apply(frame:Frame,type:string,p:Record<string,any>,assets:Assets):Promise<Frame>
export async function encode(frame:Frame,opts:EncodeOptions):Promise<Blob>
export async function readMask(file:Blob):Promise<Mask> // 透明度或灰度
export async function writeMask(mask:Mask):Promise<Blob> // 灰度 PNG
export async function alpha(frame:Frame):Promise<Mask> // 提取输出透明度用于预览、导出
```

quality 为 1..100，compression 为 PNG 0..9，lossless 控制 WebP/AVIF，fill 为 JPEG/BMP 底色，metadata 保留 EXIF 与 DPI，icc 独立。目标大小前端迭代。请反馈各格式限制、可编辑字段名和 ICC 处理规则。

## apply 的 type 与 p

- crop {x,y,width,height,angle,trim:boolean} 先绕输入中心旋转、画布尺寸不变，再按矩形裁剪。trim 为 true 改为自动去透明或同色边缘，忽略矩形。前端负责拖线计算角度、构图线、比例约束。
- rotate {angle,flipX:boolean,flipY:boolean} 翻转后旋转，自动扩大画布容纳内容。
- canvas {width,height,anchor,fill} anchor 为 0..8 九宫格从左到右从上到下。
- resize {width,height,method} method 为 'nearest'|'bilinear'|'lanczos'，前端处理百分比和锁比例。
- dpi {dpi,width?,height?} 无尺寸则仅改 DPI，有则相应重采样。
- watermark {kind:'text'|'image',mode:'single'|'tile'|'stagger',x,y,angle,opacity,gapX,gapY,text,font,size,bold:boolean,italic:boolean,color,scale} 单个水印以 x,y 为中心，图片平铺以 x,y 为起始中心（允许负偏移）。文字 tile / stagger 忽略 x,y，以画布中心自动铺满。横纵步距为未旋转排版框宽高加 gapX/gapY 净空（px，可为零），stagger 奇数行沿行方向偏移半个横向步距，整组按 angle（度）旋转。opacity 0..1，text 已替换变量可多行，font 字体名，size 字号 px，scale 图片缩放倍数。可用 assets.image / assets.font。
- chroma {color,tolerance,spill,feather,smooth,expand,invert:boolean,strokes} tolerance/spill 为 0..100，后几个参数和 mask 一致。
- mask {feather,smooth,expand,invert:boolean,strokes} 优先用 assets.mask（前端提供 AI 结果或导入蒙版），否则对原图 alpha 编辑。feather/smooth 为像素半径，expand 为有符号像素。strokes 为 {add:boolean,radius:number,points:[number,number][] }[]。最终输出带透明度。前端 sam/bria 节点均转换为 mask 调用。
- background {mode:'transparent'|'solid'|'gradient'|'image'|'blur',color,color2,angle,blur} blur 像素半径，图片背景用 assets.image。
- exif {set:Record<string,string>,remove:string[],privacy:boolean} 先清隐私，再移除和写入。

## 构建

根目录已有 @jsquash/avif、webp、jpeg、png、piexifjs、exifr、fflate。新增 npm 依赖请告知我。默认无需预构建。若需预构建请提供 wasm/build.sh 并告知构建环境，使用相对路径或 Vite ?url 静态引入资源。根 tsconfig 使用 ES2022、moduleResolution bundler、skipLibCheck、DOM、WebWorker，非 strict。后端简单记录验证、支持范围到 wasm/README.md。
