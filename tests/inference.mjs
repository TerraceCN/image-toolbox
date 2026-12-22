// Inference-layer static checks for the FP16 release:
// BRIA FP16/FP32 official hash gates, prepareBria patch on the FP16 graph, and
// the five FP16 + five FP32 model files in models/ (kept side by side).
// Skips when models/ has no weights (CI does not ship weights).
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isBriaFP16, isBriaFP32, prepareBria, sha256Hex } from '../src/bria.ts'

const files = {
  'model_fp16.onnx': [513576499, '9dc47db40d113090ba5d7a13d8fcfd9ee4eda510ce92613219b2fe19da4746f6'],
  'vision_encoder_fp16.onnx': [314925, '7773e79d589dada8e1e630cc7eb18b17b2c5b4faeb1eaab5ebf9df618ecbd50a'],
  'vision_encoder_fp16.onnx_data': [67005504, 'a4dd3759e9b6a476d991fb3493787992e78777e51462695e1bede71ae258103e'],
  'prompt_encoder_mask_decoder_fp16.onnx': [229799, '00ac7200451f246e8307aa1a1648113f47dc45625738406403a0e6b86c69fc55'],
  'prompt_encoder_mask_decoder_fp16.onnx_data': [10454016, '027b457a53f5bd76bb401c59555448451d04b4eab6d2f6a6758406b40133ee2c'],
  'model.onnx': [1024331469, '5b486f08200f513f460da46dd701db5fbb47d79b4be4b708a19444bcd4e79958'],
  'vision_encoder.onnx': [354238, '4f30aacd3aaefbca81a0b7fe4c1fc96345570ea0a6f80ced599493d1b3be2e8c'],
  'vision_encoder.onnx_data': [134084864, 'e83df9866a5afe68ea7f0f721f18f65137fc3acbf0da1c74e946d363e09c69cc'],
  'prompt_encoder_mask_decoder.onnx': [213114, '874414704c5d686db7d206a35f6e15d26563d50c8c4468fccc6739bd7e491dcf'],
  'prompt_encoder_mask_decoder.onnx_data': [20958208, 'e9874d900dd4134ed60eab1e97910327c2419e0b2954485d8fd6e7f1a1470f47'],
}
const names = Object.keys(files)
if (!names.every((n) => existsSync('models/' + n))) {
  console.log('SKIP · inference checks need models/ weights (' + names.length + ' files)')
  process.exit(0)
}

// 1) Both releases stay in models/ with exact length and SHA-256.
const hashFile = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
for (const [name, [size, sha]] of Object.entries(files)) {
  const path = 'models/' + name
  assert.equal(statSync(path).size, size, name + ' size')
  assert.equal(hashFile(path), sha, name + ' sha256')
}
console.log('PASS · 5 FP16 + 5 FP32 model files match pinned lengths and SHA-256')

// 2) BRIA gates accept only their own official release; wrong length is cheap-rejected.
const fp16 = new Uint8Array(readFileSync('models/model_fp16.onnx'))
const fp32 = new Uint8Array(readFileSync('models/model.onnx'))
assert.equal(await isBriaFP16(fp16), true)
assert.equal(await isBriaFP32(fp32), true)
assert.equal(await isBriaFP16(fp32), false)
assert.equal(await isBriaFP32(fp16), false)
assert.equal(await sha256Hex(fp16.subarray(0, 64)), createHash('sha256').update(fp16.subarray(0, 64)).digest('hex'))
// Same official FP16 length but one changed byte must still be rejected.
const altered = new Uint8Array(fp16)
altered[0] ^= 1
assert.equal(await isBriaFP16(altered), false)
console.log('PASS · isBriaFP16/isBriaFP32 accept only official bytes (length + SHA-256)')

// 3) Same in-memory prepareBria patch works on the FP16 graph and is deterministic.
const copy = new Uint8Array(fp16)
const prep = prepareBria(copy)
assert(prep.bytes.length < fp16.length, 'patch should drop value_info/Sum nodes')
assert.equal(prep.forceCpuNodeNames.length, 63)
const again = prepareBria(new Uint8Array(fp16))
assert.equal(prep.bytes.length, again.bytes.length)
assert.equal(await sha256Hex(prep.bytes), await sha256Hex(again.bytes))
assert.deepEqual(again.forceCpuNodeNames, prep.forceCpuNodeNames)
const prep32 = prepareBria(new Uint8Array(fp32))
assert.equal(prep32.forceCpuNodeNames.length, 63)
console.log(
  'PASS · prepareBria patches FP16 and FP32 official graphs deterministically',
  JSON.stringify({
    fp16Bytes: fp16.length,
    fp16PatchedBytes: prep.bytes.length,
    fp16DroppedBytes: fp16.length - prep.bytes.length,
    forceCpuNodes: prep.forceCpuNodeNames.length,
    fp32PatchedBytes: prep32.bytes.length,
  }),
)
