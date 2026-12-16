import { bestThinkingCell, isApproved, matrixCell, seriesKey } from './aggregate.js'
import {
  RATING_ANCHOR, RATING_BOOTSTRAP, RATING_MIN_PROBLEMS, RATING_PRIOR_TAU, RATING_SCALE,
  arenaGaussian, arenaRandom, bootstrapDispersion, compileIrtCells,
  createBootstrapIrtSolver, createIrtBootstrapWorkspace, createIrtSolver,
  emptyIrtStats, ratingNormalizedScore, setIrtCell,
} from './score.js'
import { RATING_VERSION } from './ratingVersion.js'

export { RATING_VERSION } from './ratingVersion.js'
const DEFAULT_SEED = 'k4u-rating-v3'
const MAX_BOOTSTRAP_BYTES = 32 * 1024 * 1024
const pause = () => new Promise((resolve) => setTimeout(resolve, 0))
const cellKey = (model, pid) => JSON.stringify([model, pid])
const now = () => performance.now()

function graphFingerprint(keys) {
  let hash = 2166136261
  for (const key of keys) {
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
    hash = Math.imul(hash ^ 0, 16777619)
  }
  return hash >>> 0
}

function sameSubmissions(rawSubs, compactSubs) {
  const len = Array.isArray(rawSubs) ? rawSubs.length : 0
  if (len !== compactSubs.length) return false
  for (let i = 0; i < len; i++) {
    const raw = rawSubs[i]
    const prev = compactSubs[i]
    if (!Object.is(raw?.score ?? null, prev.score) || !Object.is(raw?.result, prev.result)) return false
  }
  return true
}

function sameSourceRecord(source, id, entry) {
  const prev = entry.record
  return Object.is(id, prev.id)
    && Object.is(source.model, entry.rawModel)
    && Object.is(source.pid, prev.pid)
    && Object.is(source.thinking, prev.thinking)
    && Object.is(source.status, prev.status)
    && sameSubmissions(source.submissions, prev.submissions)
}

function sameCompactRecord(a, b) {
  return Object.is(a.id, b.id)
    && Object.is(a.model, b.model)
    && Object.is(a.pid, b.pid)
    && Object.is(a.thinking, b.thinking)
    && Object.is(a.status, b.status)
    && sameSubmissions(a.submissions, b.submissions)
}

export class RatingCancelled extends Error {
  constructor() { super('Rating calculation cancelled'); this.name = 'RatingCancelled' }
}

function compactRecord(record, model = seriesKey(record)) {
  return {
    id: record.id, model, pid: record.pid, thinking: record.thinking,
    status: record.status,
    submissions: (record.submissions || []).map((sub) => ({ score: sub.score ?? null, result: sub.result })),
  }
}

export function ratingCellValue(records, model, pid, mode) {
  if (!records.length || mode === 'status') return null
  if (mode === 'bestLevel' || mode === 'bestScore') {
    return bestThinkingCell(records, mode === 'bestLevel' ? 'level' : 'score', 'trajectory').value ?? null
  }
  const cell = matrixCell(records, model, pid)
  return (mode === 'final' ? cell.finalInfo : cell.trajectoryInfo)?.avg ?? null
}

async function fit(stats, players, initialStrengths, initialDifficulties, opts, cancelled) {
  const solve = async (initStrengths, initDiffs, limit) => {
    const solver = createIrtSolver(players, stats, {
      ...opts, initialStrengths: initStrengths, initialDifficulties: initDiffs, maxIterations: limit,
    })
    let lastYield = now()
    while (!solver.done) {
      if (cancelled()) throw new RatingCancelled()
      solver.advance(32)
      if (!solver.done && now() - lastYield >= 8) { await pause(); lastYield = now() }
    }
    if (cancelled()) throw new RatingCancelled()
    return solver
  }
  const hasWarm = Boolean(initialStrengths?.size || initialDifficulties?.size)
  let solver = await solve(initialStrengths, initialDifficulties, hasWarm ? 2000 : 10000)
  const warmIterations = hasWarm ? solver.iterations : 0
  let fallback = false
  if (!solver.converged && hasWarm) {
    fallback = true
    solver = await solve(null, null, 10000)
  }
  if (!solver.converged) throw new Error('Rating did not converge within 10000 iterations')
  return {
    ratings: solver.ratings(), strengths: solver.strengths(), difficulties: solver.difficulties(),
    theta: solver.thetaArray(),
    iterations: solver.iterations, maxDelta: solver.maxDelta, warmIterations, fallback,
  }
}

async function fitBootstrapSample(compiled, ws, multiplicity, opts, initialTheta, initialBetaByP0, cancelled, yieldState) {
  const solve = async (initTheta, initBeta, limit) => {
    const solver = createBootstrapIrtSolver(compiled, ws, multiplicity, {
      ...opts, initialTheta: initTheta, initialBetaByP0: initBeta, maxIterations: limit,
    })
    while (!solver.done) {
      if (cancelled()) throw new RatingCancelled()
      solver.advance(32)
      if (!solver.done && now() - yieldState.lastYield >= 8) {
        await pause()
        yieldState.lastYield = now()
      }
    }
    if (cancelled()) throw new RatingCancelled()
    return solver
  }
  const hasWarm = Boolean(initialTheta?.length)
  let solver = await solve(initialTheta, initialBetaByP0, hasWarm ? 2000 : 10000)
  if (!solver.converged && hasWarm) {
    solver = await solve(null, null, 10000)
  }
  if (!solver.converged) throw new Error('Rating did not converge within 10000 iterations')
  return solver
}

/** One engine belongs to one epoch, visibility scope, and matrix metric. */
export class IncrementalRatingEngine {
  constructor({ mode = 'bestLevel', seed = DEFAULT_SEED, bootstrap = RATING_BOOTSTRAP, ...opts } = {}) {
    this.mode = mode
    this.seed = seed
    this.bootstrap = bootstrap
    this.opts = opts
    this.records = new Map()
    this.cells = new Map()
    this.byProblem = new Map()
    this.scoredByProblem = new Map()
    this.problemIds = new Set()
    this.activeCells = new Map()
    this.activeByProblem = new Map()
    this.stats = emptyIrtStats()
    this.strengths = new Map()
    this.difficulties = new Map()
    this.pointTheta = null
    this.ratings = new Map()
    this.samples = []
    this.sampleCellKeys = []
    this.compiled = null
    this.cellSlotById = null
    this.graphFingerprint = 0
    this.lastDiagnostics = {}
    this.ready = false
    this.pointCurrent = false
  }

  update(records, problems) {
    const affected = new Set(), seen = new Set()
    const nextProblems = new Set()
    if (problems) {
      for (const problem of Object.values(problems)) {
        if (problem?.pid) nextProblems.add(problem.pid)
      }
    }
    const touch = (record) => affected.add(cellKey(record.model, record.pid))
    const remove = (id, old) => {
      this.cells.get(cellKey(old.record.model, old.record.pid))?.records.delete(id)
      touch(old.record)
      this.records.delete(id)
    }
    let changedRecords = 0
    for (let i = 0; i < records.length; i++) {
      const source = records[i]
      if (!isApproved(source)) continue
      const id = source.id ?? `anonymous:${i}`
      if (seen.has(id)) throw new Error('Duplicate record id in rating input')
      seen.add(id)
      const old = this.records.get(id)
      if (old && sameSourceRecord(source, id, old)) continue
      const record = compactRecord(source)
      if (old && sameCompactRecord(record, old.record)) {
        old.rawModel = source.model
        continue
      }
      changedRecords++
      if (old) remove(id, old)
      const key = cellKey(record.model, record.pid)
      let cell = this.cells.get(key)
      if (!cell) {
        cell = { key, model: record.model, pid: record.pid, records: new Map(), value: null }
        this.cells.set(key, cell)
        if (!this.byProblem.has(record.pid)) this.byProblem.set(record.pid, new Map())
        this.byProblem.get(record.pid).set(record.model, cell)
      }
      cell.records.set(id, record)
      this.records.set(id, { record, rawModel: source.model })
      touch(record)
    }
    for (const [id, old] of this.records) {
      if (!seen.has(id)) { changedRecords++; remove(id, old) }
    }
    if (this.problemIds.size !== nextProblems.size || [...this.problemIds].some((pid) => !nextProblems.has(pid))) {
      for (const [key, cell] of this.cells) {
        if (this.problemIds.has(cell.pid) !== nextProblems.has(cell.pid)) affected.add(key)
      }
    }
    this.problemIds = nextProblems

    const changedCells = [], affectedProblems = new Set()
    for (const key of affected) {
      const cell = this.cells.get(key)
      if (!cell) continue
      const value = nextProblems.has(cell.pid)
        ? ratingCellValue([...cell.records.values()], cell.model, cell.pid, this.mode) : null
      if (!Object.is(value, cell.value)) {
        cell.value = value
        changedCells.push(cell)
        affectedProblems.add(cell.pid)
        if (value !== null) {
          let scored = this.scoredByProblem.get(cell.pid)
          if (!scored) { scored = new Map(); this.scoredByProblem.set(cell.pid, scored) }
          scored.set(cell.model, cell)
        } else {
          const scored = this.scoredByProblem.get(cell.pid)
          if (scored) {
            scored.delete(cell.model)
            if (!scored.size) this.scoredByProblem.delete(cell.pid)
          }
        }
      }
    }

    const changes = []
    let changedEdges = 0
    for (const pid of affectedProblems) {
      const scored = this.scoredByProblem.get(pid)
      const comparative = (scored?.size || 0) >= 2
      const prevActive = this.activeByProblem.get(pid)
      const prevSize = prevActive?.size || 0
      if (!comparative) {
        if (prevActive) {
          changedEdges += prevSize * (prevSize - 1) / 2
          for (const old of prevActive.values()) {
            this.activeCells.delete(old.id)
            setIrtCell(this.stats, old, 0)
            changes.push({ id: old.id, old, next: null })
          }
          this.activeByProblem.delete(pid)
        }
        continue
      }
      let nextActive = prevActive
      if (!nextActive) { nextActive = new Map(); this.activeByProblem.set(pid, nextActive) }
      let modifiedModels = 0
      for (const [model, old] of [...nextActive.entries()]) {
        if (!scored.has(model)) {
          nextActive.delete(model)
          this.activeCells.delete(old.id)
          setIrtCell(this.stats, old, 0)
          changes.push({ id: old.id, old, next: null })
          modifiedModels++
        }
      }
      for (const [model, cell] of scored) {
        const id = cell.key
        const old = nextActive.get(model) || null
        const y = ratingNormalizedScore(cell.value, this.opts.cap, this.opts.tau)
        const next = y === null ? null : { id, pid, model, score: cell.value, y }
        if (!old && !next || old && next && old.y === next.y) continue
        if (next) {
          nextActive.set(model, next)
          this.activeCells.set(id, next)
          setIrtCell(this.stats, next, 1)
        } else {
          nextActive.delete(model)
          this.activeCells.delete(id)
          setIrtCell(this.stats, old, 0)
        }
        changes.push({ id, old, next })
        modifiedModels++
      }
      if (!nextActive.size) this.activeByProblem.delete(pid)
      if (modifiedModels > 0) {
        const n = Math.max(prevSize, nextActive.size)
        const untouched = Math.max(0, n - modifiedModels)
        changedEdges += n * (n - 1) / 2 - untouched * (untouched - 1) / 2
      }
    }

    for (const key of affected) {
      const cell = this.cells.get(key)
      if (cell && !cell.records.size) {
        this.cells.delete(key)
        const models = this.byProblem.get(cell.pid)
        models?.delete(cell.model)
        if (models && !models.size) this.byProblem.delete(cell.pid)
      }
    }

    const graphChanged = changes.some(({ old, next }) => !old || !next)
    if (graphChanged) {
      this.samples = []
      this.sampleCellKeys = [...this.activeCells.keys()].sort()
      this.graphFingerprint = graphFingerprint(this.sampleCellKeys)
      this.compiled = null
      this.cellSlotById = null
      this.pointTheta = null
    } else if (changes.length && this.compiled && this.cellSlotById) {
      for (let i = 0; i < changes.length; i++) {
        const change = changes[i]
        const slot = this.cellSlotById.get(change.id)
        if (slot !== undefined && slot >= 0) {
          this.compiled.baseY[slot] = Math.max(1e-6, Math.min(1 - 1e-6, change.next.y))
        }
      }
    }
    if (changes.length) { this.ready = false; this.pointCurrent = false }

    let edges = 0
    for (const byModel of this.activeByProblem.values()) edges += byModel.size * (byModel.size - 1) / 2
    return {
      changedRecords, affectedCells: affected.size, changedCells: changedCells.length,
      changedActiveCells: changes.length, activeCells: this.activeCells.size,
      changedEdges, graphChanged, edges,
      records: this.records.size, players: this.stats.models.size,
    }
  }

  pointRows(fitted) {
    const anchor = this.opts.anchor ?? RATING_ANCHOR
    const scale = this.opts.scale ?? RATING_SCALE
    const minProblems = this.opts.minProblems ?? RATING_MIN_PROBLEMS
    const gamesByModel = new Map()
    for (const byModel of this.activeByProblem.values()) {
      const opp = byModel.size - 1
      if (opp <= 0) continue
      for (const m of byModel.keys()) gamesByModel.set(m, (gamesByModel.get(m) || 0) + opp)
    }
    const out = new Map()
    for (const [model, rating] of fitted) {
      const mStat = this.stats.models.get(model)
      const problems = mStat?.problems || 0
      const games = gamesByModel.get(model) || 0
      const share = mStat?.wy || 0
      const avgMastery = problems ? share / problems : null
      const winShare = 1 / (1 + Math.pow(10, -(rating - anchor) / scale))
      const lowSample = problems < minProblems
      out.set(model, {
        rating, problems, games, share, avgMastery, winShare, lowSample, variance: null, sd: null, lo: null, hi: null,
        status: lowSample ? `样本少(${problems} 题)` : '正式榜',
      })
    }
    return out
  }

  async calculate(records, problems, { emit = () => {}, cancelled = () => false } = {}) {
    const started = now()
    const delta = this.update(records, problems)
    const diagnostics = { ...delta, incremental: true, cacheHit: this.ready && !delta.changedActiveCells }
    if (diagnostics.cacheHit) {
      this.lastDiagnostics = {
        ...this.lastDiagnostics, ...diagnostics, iterations: 0, warmIterations: 0,
        sampleIterations: 0, pointMs: 0, elapsedMs: now() - started,
      }
      emit({ kind: 'ready', ratings: this.ratings, diagnostics: this.lastDiagnostics })
      return this.ratings
    }
    const players = [...this.stats.models.keys()].sort()
    if (!players.length) {
      this.ratings = new Map()
      this.strengths = new Map()
      this.difficulties = new Map()
      this.pointTheta = null
      this.compiled = null
      this.cellSlotById = null
      this.ready = true
      this.pointCurrent = true
      this.lastDiagnostics = { ...diagnostics, pointMs: now() - started, elapsedMs: now() - started }
      emit({ kind: 'ready', ratings: this.ratings, diagnostics: this.lastDiagnostics })
      return this.ratings
    }
    if (!this.pointCurrent) {
      const fitted = await fit(this.stats, players, this.strengths, this.difficulties, this.opts, cancelled)
      this.strengths = fitted.strengths
      this.difficulties = fitted.difficulties
      this.pointTheta = fitted.theta
      this.ratings = this.pointRows(fitted.ratings)
      this.pointCurrent = true
      Object.assign(diagnostics, {
        iterations: fitted.iterations, warmIterations: fitted.warmIterations,
        coldFallback: fitted.fallback, maxDelta: fitted.maxDelta,
      })
    }
    diagnostics.pointMs = now() - started
    emit({ kind: 'point', ratings: this.ratings, diagnostics: { ...diagnostics } })
    if (cancelled()) throw new RatingCancelled()
    if (this.bootstrap > 0) {
      await pause()
      if (cancelled()) throw new RatingCancelled()
    }

    const cellCount = this.sampleCellKeys.length
    const comparativeProblems = this.activeByProblem.size
    const estimatedBytes = this.bootstrap * (cellCount * 4 + players.length * 16 + comparativeProblems * 8 + 64)
    const retain = estimatedBytes <= (this.opts.maxBootstrapBytes ?? MAX_BOOTSTRAP_BYTES)
    const existingSamples = this.samples.filter(Boolean).length
    let sampleIterations = 0

    if (this.bootstrap > 0 && cellCount > 0) {
      if (!this.compiled) {
        const cells = this.sampleCellKeys.map((id) => this.activeCells.get(id))
        this.compiled = compileIrtCells(players, cells)
        const slotById = new Map()
        for (let i = 0; i < cellCount; i++) slotById.set(this.sampleCellKeys[i], this.compiled.cellToSlot[i])
        this.cellSlotById = slotById
      }
      const compiled = this.compiled
      const ws = createIrtBootstrapWorkspace(compiled)
      const anchor = Number(this.opts.anchor ?? RATING_ANCHOR)
      const scale = Number(this.opts.scale ?? RATING_SCALE)
      const eloPerNat = scale / Math.LN10
      const pointTheta = this.pointTheta?.length === players.length
        ? this.pointTheta
        : Float64Array.from(players, (m) => {
          const s = this.strengths.get(m)
          return Number.isFinite(s) && s > 0 ? Math.log(s) : 0
        })
      const pointBetaByP0 = new Float64Array(compiled.P0).fill(NaN)
      for (let p0 = 0; p0 < compiled.P0; p0++) {
        const d = this.difficulties.get(compiled.basePids[p0])
        if (Number.isFinite(d)) pointBetaByP0[p0] = (d - anchor) / eloPerNat
      }
      const priorTau = Math.max(1e-6, Number(this.opts.priorTau) || RATING_PRIOR_TAU)
      const priorStd = 1 / Math.sqrt(priorTau)
      const sampleMatrix = players.map(() => new Float64Array(this.bootstrap))
      const ratingBuf = new Float64Array(players.length)
      const yieldState = { lastYield: now() }

      for (let b = 0; b < this.bootstrap; b++) {
        if (cancelled()) throw new RatingCancelled()
        let sample = this.samples[b]
        if (!sample) {
          const random = arenaRandom(`${this.seed}:${b}:${this.graphFingerprint}`)
          const multiplicity = new Uint32Array(cellCount)
          for (let i = 0; i < cellCount; i++) multiplicity[Math.floor(random() * cellCount)]++
          const priorTargets = new Float64Array(players.length)
          for (let i = 0; i < players.length; i++) priorTargets[i] = arenaGaussian(random) * priorStd
          sample = { multiplicity, priorTargets, theta: null, betaByP0: null }
          if (retain) this.samples[b] = sample
        }
        const bootSolver = await fitBootstrapSample(
          compiled,
          ws,
          sample.multiplicity,
          { ...this.opts, priorTargets: sample.priorTargets },
          sample.theta || pointTheta,
          sample.betaByP0 || pointBetaByP0,
          cancelled,
          yieldState,
        )
        sampleIterations += bootSolver.iterations
        if (retain) {
          sample.theta = bootSolver.thetaArray()
          const nextBeta = sample.betaByP0?.length === compiled.P0
            ? sample.betaByP0
            : new Float64Array(compiled.P0).fill(NaN)
          bootSolver.writeBetaByP0(nextBeta)
          sample.betaByP0 = nextBeta
        }
        bootSolver.writeRatings(ratingBuf)
        for (let mi = 0; mi < players.length; mi++) sampleMatrix[mi][b] = ratingBuf[mi]
        if (now() - yieldState.lastYield >= 8) {
          await pause()
          yieldState.lastYield = now()
        }
      }
      if (cancelled()) throw new RatingCancelled()
      const nextRatings = new Map()
      for (let mi = 0; mi < players.length; mi++) {
        const model = players[mi]
        const row = this.ratings.get(model)
        const { lo, hi, variance, sd } = bootstrapDispersion(sampleMatrix[mi])
        nextRatings.set(model, { ...row, variance, sd, lo, hi })
      }
      this.ratings = nextRatings
    } else {
      if (cancelled()) throw new RatingCancelled()
      const nextRatings = new Map()
      for (const [model, row] of this.ratings) {
        nextRatings.set(model, { ...row, variance: null, sd: null, lo: null, hi: null })
      }
      this.ratings = nextRatings
    }

    this.ready = true
    this.lastDiagnostics = {
      ...diagnostics, bootstrap: this.bootstrap, bootstrapReused: existingSamples === this.bootstrap,
      bootstrapRetained: retain, bootstrapBytes: retain ? estimatedBytes : 0,
      sampleIterations, elapsedMs: now() - started,
    }
    emit({ kind: 'ready', ratings: this.ratings, diagnostics: this.lastDiagnostics })
    return this.ratings
  }

  checkpoint() {
    return {
      version: RATING_VERSION, mode: this.mode, seed: this.seed, bootstrap: this.bootstrap,
      records: [...this.records.values()].map(({ record }) => record), problemIds: [...this.problemIds],
      strengths: [...this.strengths], difficulties: [...this.difficulties], ratings: [...this.ratings], ready: this.ready,
    }
  }

  restore(checkpoint) {
    if (checkpoint?.version !== RATING_VERSION || checkpoint.mode !== this.mode
      || checkpoint.seed !== this.seed || checkpoint.bootstrap !== this.bootstrap) return false
    try {
      if (!Array.isArray(checkpoint.records) || !Array.isArray(checkpoint.problemIds)) return false
      this.update(checkpoint.records, Object.fromEntries(checkpoint.problemIds.map((pid) => [pid, { pid }])))
      const players = new Set(this.stats.models.keys())
      const compProblems = new Set(this.activeByProblem.keys())
      const ratings = new Map(checkpoint.ratings)
      const strengths = new Map(checkpoint.strengths)
      const difficulties = new Map(checkpoint.difficulties || [])
      if (ratings.size !== players.size || strengths.size !== players.size || difficulties.size !== compProblems.size) return false
      for (const model of players) {
        if (!Number.isFinite(ratings.get(model)?.rating) || !Number.isFinite(strengths.get(model)) || strengths.get(model) <= 0) return false
      }
      for (const pid of compProblems) {
        if (!Number.isFinite(difficulties.get(pid))) return false
      }
      this.ratings = ratings
      this.strengths = strengths
      this.difficulties = difficulties
      this.pointTheta = null
      this.ready = checkpoint.ready === true
      this.pointCurrent = true
      return true
    } catch { return false }
  }
}
