'use strict'
const http = require('http')
const fs   = require('fs')
const path = require('path')
const { WebSocketServer } = require('ws')

// ── Config ────────────────────────────────────────────────
const PORT    = process.env.PORT || 8080
const TICK_MS = 50          // 20 Hz world broadcast
const SLOTS   = 6
const MATCH_S = 600

// ── Physics / combat constants (mirror the client) ────────
const GRAVITY   = 26
const BOUND     = 40 / 2 - 0.7
const HALF_H    = 0.92
const WALK      = 5.2
const SPRINT    = 11.4
const JUMP_V    = 11.5
const ATK_RANGE = 3.4
const ATK_ARC   = 0.40
const LAUNCH_F  = 28
const DT        = TICK_MS / 1000

const BOT_NAMES = ['Spudnik','Russet','Hash McGee','Tater Tot','Starchy']
const SPAWNS    = [[0,2,-12],[-8,2,-8],[8,2,-8],[-8,2,8],[8,2,8],[0,2,12]]

// ── HTTP — serves fartnite.html ───────────────────────────
const httpServer = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/fartnite.html') {
    fs.readFile(path.join(__dirname, 'fartnite.html'), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(data)
    })
  } else {
    res.writeHead(404); res.end()
  }
})

// ── WebSocket ─────────────────────────────────────────────
const wss = new WebSocketServer({ server: httpServer })

// ── Slots (6 total, starts as all bots) ───────────────────
const connections = new Array(SLOTS).fill(null)

function makeSlot(id) {
  const [sx, sy, sz] = SPAWNS[id]
  return {
    id, isBot: true,
    name: BOT_NAMES[id % BOT_NAMES.length],
    launches: 0,
    px:sx, py:sy, pz:sz,
    vx:0, vy:0, vz:0,
    rx:0, ry:0, rz:0,
    avx:0, avy:0, avz:0,
    grounded:false, hasWallJump:true,
    yaw:0, pitch:0,
    isRagdoll:false, isAttacking:false, attackTimer:0,
    atkCD:0, atkHit:false, isBlocking:false, blockSide:1,
    thinkT:0, target:-1, aiSprint:false, aiJump:false, aiJumpCD:0,
  }
}

const slots = Array.from({ length: SLOTS }, (_, i) => makeSlot(i))

// ── Match ─────────────────────────────────────────────────
let matchTime    = MATCH_S
let matchRunning = false

function startMatch() {
  for (let i = 0; i < SLOTS; i++) {
    const s = slots[i], [sx,sy,sz] = SPAWNS[i]
    Object.assign(s, {
      px:sx,py:sy,pz:sz, vx:0,vy:0,vz:0,
      rx:0,ry:0,rz:0, avx:0,avy:0,avz:0,
      isRagdoll:false, grounded:false, launches:0,
      isAttacking:false, atkCD:0, isBlocking:false, blockSide:1,
    })
  }
  matchTime    = MATCH_S
  matchRunning = true
  broadcast({ type: 'match_start' })
  console.log('Match started')
}

function endMatch() {
  matchRunning = false
  const scores  = slots.map(s => ({ id:s.id, name:s.name, launches:s.launches }))
  const winner  = [...slots].sort((a,b) => b.launches - a.launches)[0]
  broadcast({ type: 'match_end', scores, winnerId: winner.id })
  console.log(`Match over — winner: ${winner.name} (${winner.launches} launches)`)
  setTimeout(startMatch, 5000)
}

// ── Math helpers ──────────────────────────────────────────
const len3  = v => Math.sqrt(v.x*v.x + v.y*v.y + v.z*v.z)
const norm3 = v => { const l=len3(v); return l>0?{x:v.x/l,y:v.y/l,z:v.z/l}:{x:0,y:0,z:0} }
const dot2  = (a,b) => a.x*b.x + a.z*b.z
const fwdV  = y => ({ x:Math.sin(y), y:0, z:Math.cos(y) })

// ── Server-side physics (flat-floor, arena bounds only) ───
function physStep(s) {
  s.vy -= GRAVITY * DT
  s.px += s.vx * DT;  s.py += s.vy * DT;  s.pz += s.vz * DT

  if (s.isRagdoll) {
    s.rx+=s.avx*DT; s.ry+=s.avy*DT; s.rz+=s.avz*DT
    const ad = Math.pow(0.88, DT*20)
    s.avx*=ad; s.avy*=ad; s.avz*=ad
    s.vx*=Math.pow(0.995,DT*20); s.vz*=Math.pow(0.995,DT*20)
  }

  const minY = s.isRagdoll ? 0.42 : HALF_H
  s.grounded = s.py - minY <= 0.14
  if (s.py < minY) {
    s.py = minY
    if (s.vy < 0) {
      if (s.isRagdoll) {
        s.vy=-s.vy*0.60; s.vx*=0.78; s.vz*=0.78
        if (Math.abs(s.vy)<0.8) s.vy=0
        s.avx+=(Math.random()-.5)*4; s.avz+=(Math.random()-.5)*4
      } else s.vy=0
    }
  }

  const br = s.isRagdoll ? 0.58 : 0
  if (s.px> BOUND){s.px= BOUND;if(s.vx>0)s.vx=-s.vx*br}
  if (s.px<-BOUND){s.px=-BOUND;if(s.vx<0)s.vx=-s.vx*br}
  if (s.pz> BOUND){s.pz= BOUND;if(s.vz>0)s.vz=-s.vz*br}
  if (s.pz<-BOUND){s.pz=-BOUND;if(s.vz<0)s.vz=-s.vz*br}

  if (s.py < -8) {
    const [sx,sy,sz]=SPAWNS[s.id]
    Object.assign(s,{px:sx,py:4,pz:sz,vx:0,vy:0,vz:0,isRagdoll:false,rx:0,ry:0,rz:0,avx:0,avy:0,avz:0})
  }

  if (s.isRagdoll) {
    const spd = len3({x:s.vx,y:s.vy,z:s.vz})
    if (spd < 0.85 && s.grounded) {
      s.isRagdoll=false; s.vx=s.vy=s.vz=0; s.rx=s.ry=s.rz=0; s.avx=s.avy=s.avz=0
    }
  }
}

// ── Launch helper ─────────────────────────────────────────
function launchSlot(victim, attacker) {
  const d = norm3({ x:victim.px-attacker.px, y:0.65, z:victim.pz-attacker.pz })
  victim.vx=d.x*LAUNCH_F; victim.vy=d.y*LAUNCH_F; victim.vz=d.z*LAUNCH_F
  victim.avx=(Math.random()-.5)*14; victim.avy=(Math.random()-.5)*14; victim.avz=(Math.random()-.5)*14
  victim.isRagdoll = true
}

// ── Bot AI ────────────────────────────────────────────────
function botSweepHits(s) {
  const af = fwdV(s.yaw)
  for (const t of slots) {
    if (t===s || t.isRagdoll) continue
    const dv = { x:t.px-s.px, y:t.py-s.py, z:t.pz-s.pz }
    if (len3(dv) > ATK_RANGE) continue
    if (dot2(af, norm3(dv)) < ATK_ARC) continue
    launchSlot(t, s)
    s.launches++; s.atkHit = true
    if (!t.isBot && connections[t.id]) {
      sendTo(t.id, { type:'launched', vx:t.vx,vy:t.vy,vz:t.vz, avx:t.avx,avy:t.avy,avz:t.avz })
    }
    break
  }
}

function updateBot(s) {
  if (!matchRunning) return
  if (s.isRagdoll) { physStep(s); return }

  if (s.grounded) s.hasWallJump = true
  if (s.atkCD    > 0) s.atkCD    -= DT
  if (s.aiJumpCD > 0) s.aiJumpCD -= DT

  if (s.isAttacking) {
    s.attackTimer -= DT
    if (s.attackTimer <= 0) {
      botSweepHits(s)
      s.isAttacking = false
      s.atkCD = s.atkHit ? 0 : 1.0 + Math.random()*0.3
    }
  }

  s.thinkT -= DT
  if (s.thinkT <= 0) {
    s.thinkT = 0.4 + Math.random()*0.9
    let best=-1, bestD=Infinity
    for (const t of slots) {
      if (t===s || t.isRagdoll) continue
      const d2=(t.px-s.px)**2+(t.pz-s.pz)**2
      if (d2<bestD){ bestD=d2; best=t.id }
    }
    s.target   = best
    s.aiSprint = Math.random()<0.58
    s.aiJump   = Math.random()<0.28
  }

  const tgt = s.target>=0 ? slots[s.target] : null
  if (!tgt) { physStep(s); return }

  const dx=tgt.px-s.px, dz=tgt.pz-s.pz, dist=Math.sqrt(dx*dx+dz*dz)
  s.yaw   = Math.atan2(dx,dz) + Math.sin(Date.now()*0.0007+s.id*1.9)*0.30
  s.pitch = Math.atan2(tgt.py-s.py, dist)*0.4

  const sy=Math.sin(s.yaw), cy=Math.cos(s.yaw), spd=s.aiSprint?SPRINT*0.82:WALK
  let mx=0, mz=0
  if (dist>2.6)      { mx=sy*spd;      mz=cy*spd      }
  else if(dist<1.4)  { mx=-sy*spd*0.5; mz=-cy*spd*0.5 }

  if (s.grounded){ s.vx=mx; s.vz=mz }
  else{ s.vx=mx*0.38+s.vx*0.62; s.vz=mz*0.38+s.vz*0.62 }

  if (s.aiJump && s.grounded && s.aiJumpCD<=0) {
    s.vy=JUMP_V*(0.68+Math.random()*0.32); s.aiJumpCD=1.6+Math.random()*0.9; s.aiJump=false
  }

  if (!s.isAttacking && s.atkCD<=0 && dist<ATK_RANGE*1.2 && Math.random()<0.07) {
    s.isAttacking=true; s.attackTimer=0.22; s.atkHit=false
  }

  physStep(s)
}

// ── Broadcast / send helpers ──────────────────────────────
function broadcast(msg) {
  const data = JSON.stringify(msg)
  for (const ws of wss.clients)
    if (ws.readyState===1) ws.send(data)
}

function sendTo(id, msg) {
  const ws = connections[id]
  if (ws && ws.readyState===1) ws.send(JSON.stringify(msg))
}

function slotView(s) {
  return {
    id:s.id, name:s.name, isBot:s.isBot, launches:s.launches,
    px:s.px, py:s.py, pz:s.pz, yaw:s.yaw, pitch:s.pitch,
    isRagdoll:s.isRagdoll, rx:s.rx, ry:s.ry, rz:s.rz,
    isAttacking:s.isAttacking, attackTimer:s.attackTimer,
    isBlocking:s.isBlocking, blockSide:s.blockSide,
  }
}

// ── WebSocket connections ─────────────────────────────────
wss.on('connection', ws => {
  const id = slots.findIndex(s => s.isBot)
  if (id === -1) { ws.close(); return }   // arena full (6/6 humans)

  connections[id]       = ws
  slots[id].isBot       = false
  slots[id].name        = `Player${id}`
  slots[id].isRagdoll   = false
  slots[id].launches    = 0
  const [sx,sy,sz] = SPAWNS[id]
  Object.assign(slots[id],{px:sx,py:sy,pz:sz,vx:0,vy:0,vz:0})

  console.log(`Player joined → slot ${id}  (${wss.clients.size} connected)`)

  ws.send(JSON.stringify({
    type:'welcome', yourId:id,
    slots:slots.map(slotView),
    matchTime, matchRunning,
  }))

  ws.on('message', raw => {
    let msg; try { msg=JSON.parse(raw) } catch { return }
    const s = slots[id]

    if (msg.type==='name') {
      s.name = String(msg.name).slice(0,16).replace(/[<>&"]/g,'')

    } else if (msg.type==='state') {
      // Accept client's authoritative position
      const keys = ['px','py','pz','vx','vy','vz','yaw','pitch',
                    'isRagdoll','rx','ry','rz','isAttacking','attackTimer',
                    'isBlocking','blockSide']
      for (const k of keys) if (msg[k]!==undefined) s[k]=msg[k]

    } else if (msg.type==='hit') {
      const victim = slots[msg.victimId]
      if (!victim || victim.isRagdoll) return
      // Generous range check to absorb latency
      const dv={x:victim.px-s.px,y:victim.py-s.py,z:victim.pz-s.pz}
      if (len3(dv) > ATK_RANGE * 2.5) return
      launchSlot(victim, s)
      s.launches++
      sendTo(id, { type:'hit_confirmed' })
      if (!victim.isBot) {
        sendTo(victim.id,{type:'launched',vx:victim.vx,vy:victim.vy,vz:victim.vz,
          avx:victim.avx,avy:victim.avy,avz:victim.avz})
      }
    }
  })

  ws.on('close', () => {
    console.log(`Slot ${id} disconnected`)
    connections[id] = null
    slots[id] = makeSlot(id)   // replace with fresh bot
  })

  ws.on('error', () => ws.terminate())
})

// ── Game tick ─────────────────────────────────────────────
setInterval(() => {
  if (matchRunning) {
    matchTime -= DT
    if (matchTime <= 0) { matchTime=0; endMatch() }
    for (const s of slots) if (s.isBot) updateBot(s)
  }
  broadcast({ type:'world', matchTime, matchRunning, slots:slots.map(slotView) })
}, TICK_MS)

// ── Boot ──────────────────────────────────────────────────
httpServer.listen(PORT, () => {
  console.log(`🥔  FARTNITE server → http://localhost:${PORT}`)
  console.log('   Share the Codespaces forwarded-port URL with friends!')
})

setTimeout(startMatch, 3000)  // first match starts 3 s after boot
