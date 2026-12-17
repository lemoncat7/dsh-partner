// Cordis effects return synchronous disposers. On a failed start or a hot
// reload, release every installed component exactly once, in reverse order.
export function cleanupStack(warn?:(message:string)=>void) {
  const pending:(()=>void)[]=[]
  return {
    add(stop:()=>void) { pending.push(stop) },
    close() {
      const errors:unknown[]=[]
      for (const stop of pending.splice(0).reverse()) {
        try { stop() } catch (error) { errors.push(error) }
      }
      if (!errors.length) return
      if (warn) warn('同伴有 '+errors.length+' 个组件未能正常关闭。')
      else throw new AggregateError(errors,'同伴组件未能正常关闭。')
    },
  }
}
