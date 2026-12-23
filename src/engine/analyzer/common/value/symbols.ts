/** Proxy → 原始对象。用于序列化/clone 时穿透 Proxy 访问底层数据 */
export const RAW_TARGET: unique symbol = Symbol('rawTarget')

/** 标记 UnionValue 的 field 数组 Proxy */
export const IS_UNION_ARRAY: unique symbol = Symbol('isUnionArray')

// Only constructors with a known positional layout opt in. Arbitrary options
// (including proxies and objects with accessors) never need to be inspected.
export const FIXED_VALUE: unique symbol = Symbol('fixed value')

// Registration tokens carry no references to a symbol table or its values.
export interface SymbolIdentity {
  uuid: string
  nodeHash?: string
  typeName?: string
  qid?: string
  registered?: object
}
