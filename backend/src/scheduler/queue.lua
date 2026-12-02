-- KEYS[1] is the versioned state for one demo queue. Redis serializes transitions.
local operation, value, scope = ARGV[1], ARGV[2], ARGV[3]
local capacity, slots = 48, 4
local nowparts = redis.call('TIME')
local now = tonumber(nowparts[1]) * 1000 + math.floor(tonumber(nowparts[2]) / 1000)
local raw = redis.call('GET', KEYS[1])
local state = raw and cjson.decode(raw) or {nextId=0, version=0, jobs={}, heartbeats={}}
local run = state.run
local sources = {
  {'storefront', 'Fulfill checkout', 750, 1}, {'warehouse', 'Sync inventory', 1050, 2},
  {'support', 'Process refund', 650, 1}, {'catalog', 'Refresh catalog', 1250, 3}
}
local presets = {single={'Single command', 1, 1, 0}, normal={'Normal traffic', 12, 2, 850},
                 burst={'Flash sale', 160, 16, 230}}
local function encode(data) return cjson.encode(data) end
local changed = false
local function event(status, source, description, job)
  if not run or (job and job.run ~= run.id) then return end
  local item = {runId=run.id, status=status, source=source, message=description, time=now}
  if job then item.id=job.id; item.worker=job.worker end
  table.insert(run.events, 1, item)
  if #run.events > 50 then table.remove(run.events) end
end
local function countRun()
  local count = 0
  for _, job in ipairs(state.jobs) do
    if run and job.run == run.id then count = count + 1 end
  end
  return count
end
local function enqueue(source, id)
  state.nextId = state.nextId + 1
  local job = {id=tostring(state.nextId), sequence=state.nextId, source=source[1],
               label=source[2], duration=source[3], priority=source[4], status='ready',
               run=id, queuedAt=now, attempt=0}
  table.insert(state.jobs, job)
  event('accepted', job.source, job.label, job)
end
local function finish(index, job, failure)
  if job.run ~= 0 and run and job.run == run.id then
    if failure then run.failed = run.failed + 1
    else table.insert(run.durations, now - job.queuedAt) end
    event(failure and 'failed' or 'completed', job.source, failure or job.label .. ' completed.', job)
  end
  table.remove(state.jobs, index)
end
local function retry(job, message)
  event('retry', job.source, message, job)
  job.status = 'delayed'
  job.readyAt = now + 800 * 2 ^ (job.attempt - 1)
  job.worker = nil
  job.owner = nil
end
local function recover()
  for index = #state.jobs, 1, -1 do
    local job = state.jobs[index]
    if job.status == 'active' and job.leaseUntil <= now then
      if job.attempt >= 3 then finish(index, job, 'Worker lease expired.')
      else retry(job, 'Worker lease expired. Retrying.'); changed = true end
      changed = true
    elseif job.status == 'delayed' and job.readyAt <= now then
      job.status = 'ready'
      changed = true
    end
  end
end
local function produce()
  if not run or not run.sending or now < run.nextAt then return end
  local preset = presets[run.name]
  if run.sent < run.total then
    for _ = 1, math.min(preset[3], run.total - run.sent) do
      local index = run.sent % #sources + 1
      local source = sources[index]
      run.sent = run.sent + 1
      if #state.jobs < capacity then
        enqueue(source, run.id)
        run.accepted = run.accepted + 1
      else
        table.insert(run.deferredSources, index)
        run.deferred = run.deferred + 1
        event('deferred', source[1], 'Queue full. The traffic generator will retry.')
      end
    end
    run.nextAt = now + preset[4]
    if run.sent == run.total then
      run.deadline = now + 120000
      run.nextAt = now + 2000
    end
  elseif now >= run.deadline then
    run.error = 'Admission retry window expired.'
    run.sending = false
  else
    while #run.deferredSources > 0 and #state.jobs < capacity do
      enqueue(sources[table.remove(run.deferredSources, 1)], run.id)
      run.accepted = run.accepted + 1
    end
    run.nextAt = now + 2000
  end
  if run.sent == run.total and #run.deferredSources == 0 then run.sending = false end
  changed = true
end
local function precedes(a, b)
  if a.priority ~= b.priority then return a.priority < b.priority end
  return a.sequence < b.sequence
end
local function workerStatus()
  local names, online = {}, true
  for i=1, slots do
    local name = 'Worker ' .. i
    names[i] = name
    online = online and (state.heartbeats[name] or 0) > now-7000
  end
  return names, online
end
local result = {code=200}
recover()
if operation == 'start' then
  local _, online = workerStatus()
  if not presets[value] then result.code=400
  elseif run and (run.sending or countRun() > 0) then result.code=409
  elseif not online then result.code=503
  else
    local preset = presets[value]
    state.version = state.version + 1
    run = {id=state.version, name=value, label=preset[1], startedAt=now, nextAt=now,
           sent=0, total=preset[2], accepted=0, deferred=0, deferredSources={}, sending=true,
           events={}, durations={}, failed=0, history={}}
    state.run = run
    changed = true
    result.code = 202
  end
elseif operation == 'manual' then
  local source
  for _, candidate in ipairs(sources) do if candidate[1] == value then source=candidate end end
  if not source then result.code=400
  elseif #state.jobs >= capacity then result.code=429
  else enqueue(source, 0); changed=true; result.code=202 end
elseif operation == 'poll' then
  local last = state.heartbeats[value]
  if not last or last < now - 2000 then state.heartbeats[value]=now; changed=true end
  produce()
  local active, ready, workerBusy = 0, nil, false
  for _, job in ipairs(state.jobs) do
    if job.status == 'active' then
      active = active + 1
      if job.worker == value then workerBusy=true end
    elseif job.status == 'ready' and (not ready or precedes(job, ready)) then ready=job end
  end
  if ready and active < slots and not workerBusy then
    ready.attempt = ready.attempt + 1
    ready.status = 'active'
    ready.startedAt = now
    ready.leaseUntil = now + 10000
    ready.worker = value
    ready.owner = scope
    event('running', ready.source, 'Picked up attempt ' .. ready.attempt .. '.', ready)
    result.job=ready
    changed=true
  end
elseif operation == 'finish' then
  for index, job in ipairs(state.jobs) do
    if job.id == value and job.status == 'active' and job.owner == scope then
      if job.source == 'warehouse' and job.attempt == 1 then retry(job, 'Simulated warehouse timeout.')
      else finish(index, job) end
      changed=true
      break
    end
  end
elseif operation == 'snapshot' then
  local names, online = workerStatus()
  result = {capacity=capacity, slots=slots, timestamp=now, workerNames=names, workersOnline=online, run=cjson.null}
  if run then
    local waiting, active, delayed = {}, {}, {}
    for _, job in ipairs(state.jobs) do
      if job.run == run.id then
        local target = job.status == 'ready' and waiting or (job.status == 'active' and active or delayed)
        table.insert(target, {id=job.id, source=job.source, label=job.label, worker=job.worker,
                              startedAt=job.startedAt, sequence=job.sequence, priority=job.priority})
      end
    end
    table.sort(waiting, precedes)
    local durations = {}
    for i, duration in ipairs(run.durations) do durations[i]=duration end
    table.sort(durations)
    local open = #waiting + #active + #delayed
    local running = run.sending or open > 0
    local last = run.history[#run.history]
    if not last or (running and now-last.time >= 300) or (not running and last.running) then
      table.insert(run.history, {time=now, open=open, running=running})
      if #run.history > 450 then table.remove(run.history, 1) end
      changed=true
    end
    result.run = {id=run.id, label=run.label, name=run.name, startedAt=run.startedAt,
      total=run.total, sent=run.sent, deferred=run.deferred, pending=#run.deferredSources,
      accepted=run.accepted, sending=run.sending, running=running, failed=run.failed,
      completed=#durations, p95=durations[math.ceil(#durations * .95)] or cjson.null,
      error=run.error, open=open, waiting=waiting, active=active, delayed=delayed,
      history=run.history, events=run.events}
  end
end
if changed then redis.call('SET', KEYS[1], encode(state)) end
return encode(result)
