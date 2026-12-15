// The 0.3 host moved session creation out of SessionStore. No persistent
// provider is installed in either case. Detach before closing the event log.
export async function sessionHost(ctx,host) {
  const split=!(await host('dsh-session')).SessionStore
  const cleanups=[]
  for(const service of split?['dsh-session-data-persisted','dsh-session-store','dsh-session-projection']:['dsh-session']){
    const loaded=await ctx.plugin((await host(service)).default)
    cleanups.push(()=>loaded.dispose())
  }
  async function prepare(id,options={}){
    if(!split)return ctx.sessions.prepare(id,options)
    const {meta,...seed}=options
    const data=await ctx.sessionData.create(id,meta,seed)
    cleanups.push(()=>data.close())
    return ctx.sessions.prepare(data,{mode:'create'})
  }
  return {
    prepare,
    async create(id,options){
      const session=await prepare(id,options)
      cleanups.push(ctx.sessions.enter(session))
      ctx.sessions.announce(session)
      return session
    },
    async dispose(){for(const close of cleanups.reverse())await close()},
  }
}
