// Node 测试专用：为 @jsquash 编解码器预注入 wasm 二进制。
// 原因：这些包在 Node 里默认用 fetch(file://...) 取 wasm，而 Node 的 fetch 不支持 file://。
// 浏览器 / Vite Worker 环境无需这一步（包内用 new URL('*.wasm', import.meta.url) 由 Vite 处理）。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { simd } from 'wasm-feature-detect';

const here = path.dirname(fileURLToPath(import.meta.url));
const nm = path.resolve(here, '../../node_modules/@jsquash');

let done = null;

export function preinitJsquash() {
  if (!done) {
    done = (async () => {
      const wasm = async (rel) => new Uint8Array(await readFile(path.join(nm, rel)));
      const jpegDec = await import('@jsquash/jpeg/decode.js');
      const jpegEnc = await import('@jsquash/jpeg/encode.js');
      const pngDec = await import('@jsquash/png/decode.js');
      const webpDec = await import('@jsquash/webp/decode.js');
      const webpEnc = await import('@jsquash/webp/encode.js');
      const avifDec = await import('@jsquash/avif/decode.js');
      const avifEnc = await import('@jsquash/avif/encode.js');
      await jpegDec.init({ wasmBinary: await wasm('jpeg/codec/dec/mozjpeg_dec.wasm') });
      await jpegEnc.init({ wasmBinary: await wasm('jpeg/codec/enc/mozjpeg_enc.wasm') });
      await pngDec.init(await wasm('png/codec/pkg/squoosh_png_bg.wasm'));
      await webpDec.init({ wasmBinary: await wasm('webp/codec/dec/webp_dec.wasm') });
      const useSimd = await simd();
      await webpEnc.init({ wasmBinary: await wasm(useSimd ? 'webp/codec/enc/webp_enc_simd.wasm' : 'webp/codec/enc/webp_enc.wasm') });
      await avifDec.init({ wasmBinary: await wasm('avif/codec/dec/avif_dec.wasm') });
      await avifEnc.init({ wasmBinary: await wasm('avif/codec/enc/avif_enc.wasm') });
    })();
  }
  return done;
}
