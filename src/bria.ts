import protobuf from 'protobufjs/minimal.js'

// Scope this compatibility path to the published single-file BRIA fp32 graph.
// Other releases and the two SAM networks retain their own layout metadata.
export async function isBriaFP32(model: Uint8Array<ArrayBuffer>) {
  if (model.length !== 1024331469) return false
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', model))
  const hex = Array.from(digest, (v) => v.toString(16).padStart(2, '0')).join('')
  return hex === '5b486f08200f513f460da46dd701db5fbb47d79b4be4b708a19444bcd4e79958'
}

// ONNX protobuf field numbers, all length-delimited. ModelProto.graph = 7,
// GraphProto.node = 1, GraphProto.value_info = 13. ORT must infer intermediate
// shapes again because GatherND is incorrectly annotated with rank six.
const bytesTag = (field: number) => (field << 3) | 2
const input = bytesTag(1),
  output = bytesTag(2),
  nodeName = bytesTag(3),
  operator = bytesTag(4)

// The caller owns a fresh Blob.arrayBuffer() copy, never the source or IDB Blob.
export function prepareBria(model: Uint8Array) {
  const r = new protobuf.Reader(model)
  while (r.pos < r.len) {
    const tag = r.uint32()
    if (tag !== bytesTag(7)) {
      r.skipType(tag & 7)
      continue
    }
    const lengthAt = r.pos
    const size = r.uint32(),
      start = r.pos,
      end = start + size
    let dest = start,
      temp = 0
    const forceCpuNodeNames: string[] = []
    while (r.pos < end) {
      const from = r.pos,
        field = r.uint32()
      if (field === bytesTag(1)) {
        const body = r.bytes()
        const node = new protobuf.Reader(body)
        let name = '',
          op = ''
        const inputs: string[] = [],
          outputs: string[] = []
        while (node.pos < node.len) {
          const key = node.uint32()
          if (key === nodeName) name = node.string()
          else if (key === operator) op = node.string()
          else if (key === input) inputs.push(node.string())
          else if (key === output) outputs.push(node.string())
          else node.skipType(key & 7)
        }
        // Wide decoder fan-out/in exceeds WebGPU's per-shader storage binding budget.
        if ((op === 'Split' && outputs.length >= 8) || (op === 'Concat' && inputs.length >= 8))
          forceCpuNodeNames.push(name)
        // Four inputs of up to 822 MB each overwhelm the WASM Sum path.
        // Preserve input order with three WebGPU-supported binary Adds.
        if (op === 'Sum' && inputs.length === 4) {
          let prev = inputs[0]
          for (let i = 1; i < inputs.length; i++) {
            const next = i === 3 ? outputs[0] : 't' + temp++
            const add = protobuf.Writer.create()
              .uint32(field)
              .fork()
              .uint32(input)
              .string(prev)
              .uint32(input)
              .string(inputs[i])
              .uint32(output)
              .string(next)
              .uint32(operator)
              .string('Add')
              .ldelim()
              .finish()
            if (dest + add.length > r.pos) throw Error('RMBG 节点空间不足')
            model.set(add, dest)
            dest += add.length
            prev = next
          }
          continue
        }
      } else r.skipType(field & 7)
      if (field === bytesTag(13)) continue
      if (dest !== from) model.copyWithin(dest, from, r.pos)
      dest += r.pos - from
    }
    const encoded = protobuf.Writer.create()
      .uint32(dest - start)
      .finish()
    if (r.pos !== end || encoded.length !== start - lengthAt) throw Error('RMBG 图结构无效')
    model.set(encoded, lengthAt)
    model.copyWithin(dest, end)
    return { bytes: model.subarray(0, dest + model.length - end), forceCpuNodeNames }
  }
  throw Error('RMBG 缺少模型图')
}
