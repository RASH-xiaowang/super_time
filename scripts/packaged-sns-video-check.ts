/** Compute the fixed synthetic reference for the packaged Electron utility-process check. */
import { createHash } from 'node:crypto'
import { SNS_HEAD_ENCRYPTED_BYTES, wxIsaac64Keystream } from '../src/backend/wechat-data/src/query/sns-keystream.ts'

const stream = await wxIsaac64Keystream('4096', SNS_HEAD_ENCRYPTED_BYTES)
if (stream.length !== SNS_HEAD_ENCRYPTED_BYTES) {
  throw new Error(`密钥流长度 ${String(stream.length)}，应为 ${String(SNS_HEAD_ENCRYPTED_BYTES)}`)
}

console.log('SNS-KEYSTREAM ' + JSON.stringify({
  bytes: stream.length,
  sha256: createHash('sha256').update(stream).digest('hex'),
}))
