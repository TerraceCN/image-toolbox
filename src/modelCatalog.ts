// Pinned upstream ONNX bytes. Never trust hashes from the download origin.
export const sources = {
  sam: {
    title: 'SAM 2.1 Tiny',
    repo: 'onnx-community/sam2.1-hiera-tiny-ONNX',
    revision: 'b9034919d2d898944252ac8984061e0efa48ed21',
    path: 'sam-b9034919-fp16/',
  },
  bria: {
    title: 'RMBG-2.0',
    repo: 'briaai/RMBG-2.0',
    path: 'rmbg-6a88d6a6-fp16/',
    revision: '6a88d6a65119856a743be87ec1e6bee6f08e1f93',
  },
}
export const mirror = 'https://img-toolbox-cdn.terrace.ink/'
export const briaParts = [
  {
    name: 'model_fp16.onnx.part01',
    size: 94371840,
    hash: '11ce35199d1030e59eb2677e4c135aa549f1cf3f65afc8e354c0c0d9fa7065bf',
  },
  {
    name: 'model_fp16.onnx.part02',
    size: 94371840,
    hash: 'fc08a568f546fd2649e88141a0fb31784da99c5b0e6224d2b8f5a86e64761765',
  },
  {
    name: 'model_fp16.onnx.part03',
    size: 94371840,
    hash: '63e8581730ae85593318bc77f1d7f57bb6f4d2e1ac6c67131e04b2a013ed6650',
  },
  {
    name: 'model_fp16.onnx.part04',
    size: 94371840,
    hash: '971cf385d0bc09f3cc600b20e28ca38a94e50a443db0b1250f157868f0066933',
  },
  {
    name: 'model_fp16.onnx.part05',
    size: 94371840,
    hash: '81ca01a9fca40d90c1bae42ec9761227e2c61d6fe842ebef774196af917cbbec',
  },
  {
    name: 'model_fp16.onnx.part06',
    size: 41717299,
    hash: '4687555855d9bb6bbff201545b6db71861f34b1077c9bddecc93329a9598b2c0',
  },
]
export type ModelKind = keyof typeof sources
export const kinds = ['sam', 'bria'] as const
export const fp16: Record<string, { size: number; hash: string }> = {
  'vision_encoder_fp16.onnx': {
    size: 314925,
    hash: '7773e79d589dada8e1e630cc7eb18b17b2c5b4faeb1eaab5ebf9df618ecbd50a',
  },
  'vision_encoder_fp16.onnx_data': {
    size: 67005504,
    hash: 'a4dd3759e9b6a476d991fb3493787992e78777e51462695e1bede71ae258103e',
  },
  'prompt_encoder_mask_decoder_fp16.onnx': {
    size: 229799,
    hash: '00ac7200451f246e8307aa1a1648113f47dc45625738406403a0e6b86c69fc55',
  },
  'prompt_encoder_mask_decoder_fp16.onnx_data': {
    size: 10454016,
    hash: '027b457a53f5bd76bb401c59555448451d04b4eab6d2f6a6758406b40133ee2c',
  },
  'model_fp16.onnx': {
    size: 513576499,
    hash: '9dc47db40d113090ba5d7a13d8fcfd9ee4eda510ce92613219b2fe19da4746f6',
  },
}

export const required = {
  sam: {
    fp16: Object.keys(fp16).filter((n) => n !== 'model_fp16.onnx'),
    fp32: [
      'vision_encoder.onnx',
      'vision_encoder.onnx_data',
      'prompt_encoder_mask_decoder.onnx',
      'prompt_encoder_mask_decoder.onnx_data',
    ],
  },
  bria: { fp16: ['model_fp16.onnx'], fp32: ['model.onnx'] },
}
export const modelNames = [
  ...kinds.flatMap((k) => [...required[k].fp16, ...required[k].fp32]),
  'model.onnx_data',
]
export const totalBytes = (kind: ModelKind) => required[kind].fp16.reduce((n, name) => n + fp16[name].size, 0)

export async function verify(name: string, bytes: Uint8Array<ArrayBuffer>, entry = fp16[name]) {
  if (!entry) return
  if (bytes.byteLength !== entry.size) throw Error(name + ' 长度校验失败，请重新获取。')
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hex = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')
  if (hex !== entry.hash) throw Error(name + ' SHA-256 校验失败，请重新获取。')
}
