import type { Client, Transaction, TransactionMode } from '@libsql/client'

/**
 * 事务进行期间,让别的读写排队等它结束。只用于本地 file: 库。
 *
 * Reason: libsql 的本地客户端开事务时会把当前连接交给事务,其余语句另开一条新连接。同一进程里
 * 两条连接同时写,后来的那条会报 SQLITE_BUSY,而且失败的语句没有收尾,会让那条连接之后的写入
 * 一直提交不了,下一次事务回滚时一起丢掉。对话里很容易撞上:上一轮的记忆整理还在后台写,
 * 他就发来「我要跑……」,这时要开事务存赛事计划。
 *
 * 注意:事务回调里只能用回调给的 tx,不能再用外层的 db,否则会互相等死。
 */
export function serializeTransactions(client: Client): Client {
  let open: Promise<void> | null = null
  const execute = client.execute.bind(client) as (...args: unknown[]) => ReturnType<Client['execute']>
  const batch = client.batch.bind(client)
  const begin = client.transaction.bind(client) as (mode?: TransactionMode) => Promise<Transaction>

  // 「看一眼有没有事务」和「动手」之间不能隔着 await,所以每处都就地写循环,不抽成函数。
  client.execute = (async (...args: unknown[]) => {
    while (open) await open
    return execute(...args)
  }) as Client['execute']
  client.batch = async (...args) => {
    while (open) await open
    return batch(...args)
  }
  client.transaction = (async (mode: TransactionMode = 'write') => {
    while (open) await open
    let release = () => {}
    open = new Promise<void>(resolve => {
      release = () => { open = null; resolve() }
    })
    try {
      const transaction = await begin(mode)
      // 新连接不会继承旧连接的设置,要重新设一遍,否则碰上 admin 正在写库就立刻报错而不是稍等。
      await execute('PRAGMA foreign_keys = ON;')
      await execute('PRAGMA busy_timeout=5000;')
      const { commit, rollback, close } = transaction
      // commit 失败时事务还开着,要等随后的 rollback / close 才算结束
      transaction.commit = async () => { await commit.call(transaction); release() }
      transaction.rollback = async () => { try { await rollback.call(transaction) } finally { release() } }
      transaction.close = () => { try { close.call(transaction) } finally { release() } }
      return transaction
    } catch (error) {
      release()
      throw error
    }
  }) as Client['transaction']
  return client
}
