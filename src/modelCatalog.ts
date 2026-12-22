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
    revision: '6a88d6a65119856a743be87ec1e6bee6f08e1f93',
  },
}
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

export async function verify(name: string, bytes: Uint8Array<ArrayBuffer>) {
  const entry = fp16[name]
  if (!entry) return
  if (bytes.byteLength !== entry.size) throw Error(name + ' 长度校验失败，请重新获取。')
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hex = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')
  if (hex !== entry.hash) throw Error(name + ' SHA-256 校验失败，请重新获取。')
}
