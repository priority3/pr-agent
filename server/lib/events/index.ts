/**
 * Event Plane 公共入口。
 * 组件侧只用 emit / emitModelVisible / assertInjection / deriveMessages；
 * 投影、seq、租户字段、审计闸的实现细节收在 store.ts，不外泄。
 */
export * from './types'
export {
  emit,
  emitModelVisible,
  assertInjection,
  sha256,
  listEvents,
  getEventsAfter,
  deriveMessages,
  deriveMessagesForSession,
  clientProject,
  projectEvents,
  eventSignature,
  type InjectionReceipt,
} from './store'
export {
  runWaterfall,
  createHookHost,
  hookFromPredicate,
  type HookContext,
  type HookRunResult,
  type WaterfallHook,
} from './hooks'
