import { parseEntry, createEntry, summarize, tasksForDate, validatePlan } from './agenda.js';
import { currentEntities } from './sync-model.js';

// Agent requests are serialized through this instance's normal persistence
// queue. A retry always uses the same UUID, even across an application crash.
export async function handleRequest(req, state, store, changed = () => {}) {
  const today = state.lastActiveDate;
  if (req.op === 'status') return {ok:true, today,
    timeZone:store.doc.sync.timeZone, reminders:state.settings.remindersEnabled !== false};
  if (req.op === 'list') {
    const date = req.date || today;
    validatePlan({date,repeat:'none',leadMinutes:0},today);
    return {ok:true, date, tasks:tasksForDate(state,date).map(t=>summarize(t,date))};
  }
  if (req.op !== 'add') throw new Error('不支持的待办命令');
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(req.id)) throw new Error('缺少有效的请求编号');
  const previous = currentEntities(store.doc).get('task:'+req.id);
  if (previous) {
    await store.queue;
    if (previous.deleted) throw new Error('此请求对应的待办已删除，请勿复用编号');
    return {ok:true, duplicate:true, task:summarize(previous.payload)};
  }
  const plan = parseEntry(req.text,today,today,req);
  const task = createEntry(state,plan,req.id);
  store.commit(state);
  await store.queue;
  changed();
  return {ok:true,task:summarize(task)};
}
export function startAgentBridge({ invoke, getState, store, changed, canProcess, getWindow, getVersion }) {
  let ended=false, busy=false, timer;
  async function poll() {
    if (ended || busy) return;
    clearTimeout(timer);
    busy=true;
    let delay=15000;
    try {
      if (!canProcess()) return;
      const request = await invoke('agent_poll');
      if (!request || !canProcess()) return;
      let result;
      try {
        result = await handleRequest(request,getState(),store,changed);
        if (request.op === 'status') {
          result.window = getWindow();
          result.version = await getVersion();
        }
      } catch (error) {
        result = {ok:false, error:String(error.message || error)};
      }
      await invoke('agent_reply',{id:request.id,result:{...result,id:request.id}});
      delay=40;
    } catch (error) {
      console.warn('本地待办接口暂不可用',error);
      delay=5000;
    } finally {
      busy=false;
      if (!ended) timer = setTimeout(poll,delay);
    }
  }
  poll();
  return { poll, stop:()=>{ended=true;clearTimeout(timer);} };
}
