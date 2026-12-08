import { Transform } from 'stream'
import type { CompilerAstPlan } from './compiler-ast-batches'

/** Collapse formatting whitespace while preserving strings and token boundaries. */
export function compactCompilerJson(plan?: CompilerAstPlan): Transform {
  // Keep the small-input loop monomorphic: planning branches on each token
  // cancelled the version-probe savings on small translation units.
  if (!plan) return compactWhitespaceOnly()
  return compactWithPlan(plan)
}

function compactWithPlan(plan: CompilerAstPlan): Transform {
  let quoted = false
  let escaped = false
  let whitespace = false
  let depth = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const output = Buffer.allocUnsafe(chunk.length + 1)
      let length = 0
      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index]
        if (quoted) {
          output[length++] = byte
          if (escaped) escaped = false
          else if (byte === 92) escaped = true
          else if (byte === 34) quoted = false
        } else if (byte === 32 || byte === 9 || byte === 10 || byte === 13) {
          whitespace = true
          // Pretty Clang dumps contain long runs of indentation.
          while (chunk[index + 1] === 32) index++
        } else {
          if (whitespace) output[length++] = 32
          whitespace = false
          if (plan.ended) {
            if (byte === 125 && !plan.closed) plan.closed = true
            else plan.invalid = true
          } else if (byte === 123 || byte === 91) {
            if (byte === 91 && depth === 1 && plan.innerStart < 0) plan.beginInner(plan.bytes + length + 1)
            depth++
          } else if (byte === 93 || byte === 125) {
            if (byte === 93 && depth === 2 && plan.innerStart >= 0) plan.boundary(plan.bytes + length, true)
            depth--
          } else if (byte === 44 && depth === 2 && plan.innerStart >= 0) plan.boundary(plan.bytes + length, false)
          output[length++] = byte
          if (byte === 34) quoted = true
        }
      }
      const compact = output.subarray(0, length)
      plan.chunk(compact)
      callback(null, compact)
    },
    flush(callback) {
      if (whitespace) {
        const tail = Buffer.from(' ')
        plan.chunk(tail)
        this.push(tail)
      }
      callback()
    },
  })
}

/** Collapse formatting whitespace while preserving strings and token boundaries. */
function compactWhitespaceOnly(): Transform {
  let quoted = false
  let escaped = false
  let whitespace = false
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const output = Buffer.allocUnsafe(chunk.length + 1)
      let length = 0
      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index]
        if (quoted) {
          output[length++] = byte
          if (escaped) escaped = false
          else if (byte === 92) escaped = true
          else if (byte === 34) quoted = false
        } else if (byte === 32 || byte === 9 || byte === 10 || byte === 13) whitespace = true
        else {
          if (whitespace) output[length++] = 32
          whitespace = false
          output[length++] = byte
          if (byte === 34) quoted = true
        }
      }
      callback(null, output.subarray(0, length))
    },
    flush(callback) {
      if (whitespace) this.push(Buffer.from(' '))
      callback()
    },
  })
}
