import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import './App.css'

const MAX_BODY_BYTES = 1_000_000

type Filing = {
  id: string
  form: string
  filed: string
  financial_year: string | null
  original: Record<string, unknown>
  normalized: { money_inr: Record<string, number> }
  source_indices: number[]
}

type AccountYear = {
  financial_year: string
  status: 'reported' | 'ambiguous' | 'missing'
  filing_ids: string[]
  selected_filing_id: string | null
  superseded_filing_ids: string[]
  annual_return_ids: string[]
  annual_return_status: 'present' | 'missing'
}

type AnalysisIssue = {
  code: string
  severity?: string
  filing_ids?: string[]
  supporting_filing_ids?: string[]
  financial_year?: string
  message?: string
}

type Analysis = {
  company: string
  currency: string
  filings: Filing[]
  accounts_by_year: AccountYear[]
  missing_accounts_years: string[]
  accounts_years_without_annual_return: string[]
  issues: AnalysisIssue[]
}

type ScreenState =
  | { kind: 'loading'; message: string }
  | { kind: 'empty'; message: string }
  | { kind: 'invalid'; message: string }
  | { kind: 'too-large'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready' }

type ChartPoint = {
  year: AccountYear
  filing: Filing | undefined
  revenue: number | null
  profit: number | null
}

const initialState: ScreenState = {
  kind: 'loading',
  message: 'Loading the supplied company filings…',
}

function formatMoney(amount: number | undefined): string {
  if (amount === undefined) return 'Not reported'
  const absolute = Math.abs(amount)
  const sign = amount < 0 ? '−' : ''
  if (absolute >= 10_000_000) {
    return `${sign}₹${(absolute / 10_000_000).toFixed(2)} crore`
  }
  if (absolute >= 100_000) {
    return `${sign}₹${(absolute / 100_000).toFixed(2)} lakh`
  }
  return `${sign}₹${new Intl.NumberFormat('en-IN', {
    maximumFractionDigits: 0,
  }).format(absolute)}`
}

function formatChartValue(amount: number, width: number) {
  const absolute = Math.abs(amount)
  const sign = amount < 0 ? '−' : ''
  const fractionDigits = width < 420 ? 0 : 1
  if (absolute >= 10_000_000) {
    return `${sign}₹${(absolute / 10_000_000).toFixed(fractionDigits)}Cr`
  }
  if (absolute >= 100_000) {
    return `${sign}₹${(absolute / 100_000).toFixed(fractionDigits)}L`
  }
  return formatMoney(amount)
}

function filingMoney(filing: Filing | undefined, field: 'revenue' | 'profit') {
  return filing?.normalized.money_inr[`${field}_inr`]
}

function summaryStory(points: ChartPoint[], analysis: Analysis) {
  const reported = points.filter(
    (point) => point.year.status === 'reported' && point.filing,
  )
  const revenuePoints = reported.filter((point) => point.revenue !== null)
  let revenueSentence: string

  if (reported.length === 0) {
    revenueSentence = 'No accounts years with a selected filing appear in these records.'
  } else if (reported.length === 1) {
    const point = reported[0]
    revenueSentence = point.revenue === null
      ? `Only one accounts year is reported, FY${point.year.financial_year}; revenue was not reported.`
      : `Only one accounts year is reported, FY${point.year.financial_year}, with revenue of ${formatMoney(point.revenue)}.`
  } else if (revenuePoints.length >= 2) {
    const first = revenuePoints[0]
    const latest = revenuePoints[revenuePoints.length - 1]
    const firstRevenue = first.revenue
    const latestRevenue = latest.revenue
    if (firstRevenue === null || latestRevenue === null) {
      revenueSentence = 'Revenue values are not available for a first-to-latest comparison.'
    } else {
      const direction = latestRevenue > firstRevenue
        ? 'rose'
        : latestRevenue < firstRevenue
          ? 'fell'
          : 'was unchanged'
      revenueSentence = `Revenue ${direction} from ${formatMoney(firstRevenue)} in FY${first.year.financial_year} to ${formatMoney(latestRevenue)} in FY${latest.year.financial_year}, across the reported years.`
    }
  } else if (revenuePoints.length === 1) {
    const onlyRevenue = revenuePoints[0]
    revenueSentence = onlyRevenue.revenue === null
      ? 'Revenue values are not reported for the selected accounts years.'
      : `Revenue is reported for FY${onlyRevenue.year.financial_year} only: ${formatMoney(onlyRevenue.revenue)}.`
  } else {
    revenueSentence = 'Revenue values are not reported for the selected accounts years.'
  }

  const lossYears = reported
    .filter((point) => point.profit !== null && point.profit < 0)
    .map((point) => `FY${point.year.financial_year}`)
  const lossSentence = lossYears.length === 0
    ? 'No reported accounts year shows a loss.'
    : lossYears.length === 1
      ? `A reported loss appears in ${lossYears[0]}.`
      : `Reported losses appear in ${lossYears.length} years: ${lossYears.join(', ')}.`

  const checks: string[] = []
  if (analysis.missing_accounts_years.length) {
    checks.push(
      `${analysis.missing_accounts_years.length} missing accounts year${analysis.missing_accounts_years.length === 1 ? '' : 's'}`,
    )
  }
  if (analysis.issues.length) {
    checks.push(`${analysis.issues.length} flagged filing item${analysis.issues.length === 1 ? '' : 's'}`)
  }
  if (analysis.accounts_years_without_annual_return.length) {
    checks.push(
      `${analysis.accounts_years_without_annual_return.length} annual-return gap${analysis.accounts_years_without_annual_return.length === 1 ? '' : 's'}`,
    )
  }
  const checksSentence = checks.length
    ? `What to check: ${checks.join(', ')}.`
    : 'What to check: no gaps or flagged items were identified in the supplied records.'

  return [revenueSentence, lossSentence, checksSentence]
}

const severityClass = (severity?: string) => {
  if (severity === 'info') return 'severity-info'
  if (severity === 'critical' || severity === 'error') return 'severity-critical'
  return 'severity-review'
}

const severityLabel = (severity?: string) => {
  if (severity === 'info') return 'Information'
  if (severity === 'critical' || severity === 'error') return 'Important'
  return 'Review'
}

function AnimatedNumber({
  value,
  format,
}: {
  value: number
  format: (value: number) => string
}) {
  const [animation, setAnimation] = useState({ target: value, value })

  useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (reducedMotion.matches || value === 0) return

    const duration = 850
    let startTime = 0
    let frame = 0

    const animate = (time: number) => {
      if (!startTime) startTime = time
      const progress = Math.min((time - startTime) / duration, 1)
      const eased = 1 - (1 - progress) ** 3
      setAnimation({ target: value, value: Math.round(value * eased) })
      if (progress < 1) {
        frame = window.requestAnimationFrame(animate)
      }
    }

    frame = window.requestAnimationFrame(animate)
    const fallback = window.setTimeout(
      () => setAnimation({ target: value, value }),
      duration + 150,
    )
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(fallback)
    }
  }, [value])

  const displayValue = animation.target === value ? animation.value : value
  return <span aria-label={format(value)}>{format(displayValue)}</span>
}

function MetricCard({
  label,
  value,
  format,
  detail,
}: {
  label: string
  value?: number
  format: (value: number) => string
  detail: string
}) {
  return (
    <article className="metric-card scroll-reveal" data-reveal>
      <p className="metric-label">{label}</p>
      <p className="metric-value">
        {value === undefined
          ? 'Not reported'
          : <AnimatedNumber value={value} format={format} />}
      </p>
      <p className="metric-detail">{detail}</p>
    </article>
  )
}

function ExpandableText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false)

  if (text.length <= 220) {
    return <p className="long-text">{text}</p>
  }

  return (
    <div className="expandable-copy">
      <p className={`long-text${expanded ? '' : ' long-text--clamped'}`}>
        {text}
      </p>
      <button
        className="text-toggle"
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? 'Show less' : 'Read full note'}
      </button>
    </div>
  )
}

function seriesPaths(
  points: ChartPoint[],
  field: 'revenue' | 'profit',
  x: (index: number) => number,
  y: (amount: number) => number,
) {
  const paths: string[] = []
  let path = ''
  points.forEach((point, index) => {
    const value = point[field]
    if (point.year.status !== 'reported' || value === null) {
      if (path) paths.push(path)
      path = ''
      return
    }
    path += `${path ? ' L' : 'M'} ${x(index)} ${y(value)}`
  })
  if (path) paths.push(path)
  return paths
}

function SeriesChart({
  field,
  title,
  points,
  flaggedIds,
  activeIndex,
  pinnedIndex,
  onHover,
  onLeave,
  onSelect,
}: {
  field: 'revenue' | 'profit'
  title: string
  points: ChartPoint[]
  flaggedIds: Set<string>
  activeIndex: number | null
  pinnedIndex: number | null
  onHover: (index: number) => void
  onLeave: () => void
  onSelect: (index: number) => void
}) {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [svgWidth, setSvgWidth] = useState(() => {
    if (typeof window === 'undefined') return 600
    return Math.max(
      280,
      Math.min(680, window.innerWidth > 760 ? (window.innerWidth - 80) / 2 : window.innerWidth - 60),
    )
  })

  useEffect(() => {
    const svg = svgRef.current
    const parent = svg?.parentElement
    if (!parent || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) {
        setSvgWidth(Math.round(entry.contentRect.width))
      }
    })
    observer.observe(parent)
    return () => observer.disconnect()
  }, [])

  const values = points
    .filter((point) => point.year.status === 'reported')
    .map((point) => point[field])
    .filter((value): value is number => value !== null)
  const hasValues = values.length > 0

  let minimum = hasValues
    ? values.reduce((current, value) => Math.min(current, value), values[0])
    : 0
  let maximum = hasValues
    ? values.reduce((current, value) => Math.max(current, value), values[0])
    : 1
  minimum = Math.min(minimum, 0)
  maximum = Math.max(maximum, 0)
  if (minimum === maximum) maximum = minimum + 1
  const padding = (maximum - minimum) * 0.08
  minimum -= padding
  maximum += padding

  const left = 34
  const right = Math.max(left + 1, svgWidth - 18)
  const top = 34
  const bottom = 220
  const x = (index: number) =>
    points.length <= 1
      ? (left + right) / 2
      : left + (index / (points.length - 1)) * (right - left)
  const y = (amount: number) =>
    bottom - ((amount - minimum) / (maximum - minimum)) * (bottom - top)
  const zeroY = y(0)
  const gap = points.length > 1 ? (right - left) / (points.length - 1) : right - left
  const barWidth = Math.min(20, gap * 0.42)
  const activePoint = activeIndex === null ? undefined : points[activeIndex]

  function choose(index: number) {
    if (pinnedIndex === index) onSelect(-1)
    else onSelect(index)
  }

  return (
    <article className="metric-chart-card scroll-reveal" data-reveal>
      <div className="metric-chart-heading">
        <h3>{title}</h3>
        <span>INR · values as filed</span>
      </div>
      {!hasValues ? (
        <div className="chart-empty">No {title.toLowerCase()} values to chart.</div>
      ) : (
        <>
          <svg
            ref={svgRef}
            className={`revenue-chart${activeIndex !== null ? ' has-active' : ''}`}
            viewBox={`0 0 ${svgWidth} 280`}
            preserveAspectRatio="none"
            role="group"
            aria-label={`${title} by financial year`}
          >
            {activeIndex !== null && activePoint ? (
              <rect
                className="chart-highlight"
                x={Math.max(left, x(activeIndex) - gap * 0.36)}
                y={top}
                width={gap * 0.72}
                height={bottom - top}
              />
            ) : null}
            {points.map((point, index) =>
              point.year.status === 'missing' ? (
                <g key={`gap-${point.year.financial_year}`}>
                  <line
                    className="chart-gap"
                    x1={x(index)}
                    x2={x(index)}
                    y1={top}
                    y2={bottom}
                  />
                  <text className="chart-gap-label" x={x(index)} y={(top + bottom) / 2}>
                    Gap
                  </text>
                </g>
              ) : point.year.status === 'ambiguous' ? (
                <line
                  key={`review-${point.year.financial_year}`}
                  className="chart-gap"
                  x1={x(index)}
                  x2={x(index)}
                  y1={top}
                  y2={bottom}
                />
              ) : null,
            )}
            <line className="chart-zero-line" x1={left} x2={right} y1={zeroY} y2={zeroY} />
            <text className="chart-zero-label" x="4" y={Math.max(top + 9, zeroY - 5)}>0</text>
            {seriesPaths(points, field, x, y).map((path, index) => (
              <path
                key={`line-${index}`}
                className={`chart-line chart-line--${field}`}
                pathLength="1"
                d={path}
              />
            ))}
            {points.map((point, index) => {
              const value = point[field]
              const filing = point.filing
              const flagged = filing ? flaggedIds.has(filing.id) : false
              if (point.year.status !== 'reported' || value === null) {
                return (
                  <text
                    key={point.year.financial_year}
                    className="chart-year"
                    x={x(index)}
                    y="255"
                    textAnchor="middle"
                  >
                    {point.year.financial_year.slice(2)}
                  </text>
                )
              }

              const valueY = y(value)
              const barY = Math.min(zeroY, valueY)
              const barHeight = Math.max(1, Math.abs(zeroY - valueY))
              const isActive = activeIndex === index
              return (
                <g
                  key={point.year.financial_year}
                  className={isActive ? 'chart-point-group is-active' : 'chart-point-group'}
                >
                  <rect
                    className={`chart-bar${value < 0 ? ' chart-bar--negative' : ''}${flagged ? ' chart-bar--flagged' : ''}`}
                    x={x(index) - barWidth / 2}
                    y={barY}
                    width={barWidth}
                    height={barHeight}
                    style={{ animationDelay: `${index * 45}ms` }}
                  />
                  <circle
                    className={`chart-dot${flagged ? ' chart-dot--flagged' : ''}`}
                    cx={x(index)}
                    cy={valueY}
                    r={flagged ? 4 : 3}
                  />
                  <text
                    className={`chart-value-label${flagged ? ' chart-value-label--flagged' : ''}`}
                    x={x(index)}
                    y={value < 0 ? Math.min(bottom - 8, valueY + 16) : Math.max(top + 11, valueY - 8)}
                    textAnchor="middle"
                    aria-hidden="true"
                  >
                    <title>{formatMoney(value)}</title>
                    {formatChartValue(value, svgWidth)}
                  </text>
                  <circle
                    className="chart-hit"
                    cx={x(index)}
                    cy={valueY}
                    r="10"
                    role="button"
                    tabIndex={0}
                    aria-label={`FY${point.year.financial_year} ${title.toLowerCase()} ${formatMoney(value)}${flagged ? ', flagged for review' : ''}. Hover, click, or tap for details.`}
                    aria-pressed={pinnedIndex === index}
                    onPointerEnter={() => {
                      if (pinnedIndex === null) onHover(index)
                    }}
                    onPointerLeave={() => {
                      if (pinnedIndex === null) onLeave()
                    }}
                    onFocus={() => {
                      if (pinnedIndex === null) onHover(index)
                    }}
                    onBlur={() => {
                      if (pinnedIndex === null) onLeave()
                    }}
                    onClick={() => choose(index)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') onSelect(-1)
                    }}
                  />
                  <text
                    className="chart-year"
                    x={x(index)}
                    y="255"
                    textAnchor="middle"
                  >
                    {point.year.financial_year.slice(2)}
                  </text>
                </g>
              )
            })}
          </svg>
          <div
            className={`chart-tooltip${activePoint ? ' chart-tooltip--active' : ''}`}
            aria-live="polite"
          >
            {activePoint ? (
              <>
                <strong>FY{activePoint.year.financial_year}</strong>
                <span>{title}: {formatMoney(activePoint[field] ?? undefined)}</span>
                {activePoint.filing ? <span>Filing {activePoint.filing.id}</span> : null}
                {activePoint.filing && flaggedIds.has(activePoint.filing.id) ? (
                  <span className="tooltip-flag">Flagged for review</span>
                ) : null}
              </>
            ) : (
              <span>Hover or tap a dot to see the filed value.</span>
            )}
          </div>
        </>
      )}
    </article>
  )
}

function Chart({ points, flaggedIds }: {
  points: ChartPoint[]
  flaggedIds: Set<string>
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const [pinnedIndex, setPinnedIndex] = useState<number | null>(null)

  function selectPoint(index: number) {
    if (index < 0 || pinnedIndex === index) {
      setActiveIndex(null)
      setPinnedIndex(null)
      return
    }
    setActiveIndex(index)
    setPinnedIndex(index)
  }

  function hoverPoint(index: number) {
    if (pinnedIndex === null) setActiveIndex(index)
  }

  function clearHover() {
    if (pinnedIndex === null) setActiveIndex(null)
  }

  return (
    <div className="metric-charts">
      <SeriesChart
        field="revenue"
        title="Revenue"
        points={points}
        flaggedIds={flaggedIds}
        activeIndex={activeIndex}
        pinnedIndex={pinnedIndex}
        onHover={hoverPoint}
        onLeave={clearHover}
        onSelect={selectPoint}
      />
      <SeriesChart
        field="profit"
        title="Profit"
        points={points}
        flaggedIds={flaggedIds}
        activeIndex={activeIndex}
        pinnedIndex={pinnedIndex}
        onHover={hoverPoint}
        onLeave={clearHover}
        onSelect={selectPoint}
      />
    </div>
  )
}

function App() {
  const [screen, setScreen] = useState<ScreenState>(initialState)
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [sourceName, setSourceName] = useState('Supplied filings')
  const [analysisVersion, setAnalysisVersion] = useState(0)
  const shellRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!analysis || !('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible')
            observer.unobserve(entry.target)
          }
        })
      },
      { threshold: 0.12, rootMargin: '0px 0px -24px 0px' },
    )
    document.querySelectorAll<HTMLElement>('[data-reveal]').forEach((element) => {
      observer.observe(element)
    })
    return () => observer.disconnect()
  }, [analysis])

  useEffect(() => {
    const desktopPointer = window.matchMedia(
      '(hover: hover) and (pointer: fine) and (min-width: 900px)',
    )
    const shell = shellRef.current
    if (!desktopPointer.matches || !shell) return

    const trackPointer = (event: PointerEvent) => {
      const bounds = shell.getBoundingClientRect()
      if (
        event.clientX < bounds.left
        || event.clientX > bounds.right
        || event.clientY < bounds.top
        || event.clientY > bounds.bottom
      ) {
        shell.classList.remove('cursor-glow-active')
        return
      }
      shell.style.setProperty('--cursor-x', `${event.clientX - bounds.left}px`)
      shell.style.setProperty('--cursor-y', `${event.clientY - bounds.top}px`)
      shell.classList.add('cursor-glow-active')
    }
    const clearGlow = () => shell.classList.remove('cursor-glow-active')

    window.addEventListener('pointermove', trackPointer, { passive: true })
    shell.addEventListener('pointerleave', clearGlow)
    return () => {
      window.removeEventListener('pointermove', trackPointer)
      shell.removeEventListener('pointerleave', clearGlow)
      shell.classList.remove('cursor-glow-active')
    }
  }, [])

  async function analyzeText(text: string, name: string) {
    if (!text.trim()) {
      setAnalysis(null)
      setScreen({ kind: 'empty', message: 'The JSON file is empty.' })
      return
    }

    if (new Blob([text]).size > MAX_BODY_BYTES) {
      setAnalysis(null)
      setScreen({
        kind: 'too-large',
        message: 'This file is larger than the 1 MB analysis limit.',
      })
      return
    }

    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      setAnalysis(null)
      setScreen({
        kind: 'invalid',
        message: 'This file is not valid JSON. Check the file and try again.',
      })
      return
    }

    if (
      typeof payload !== 'object'
      || payload === null
      || !('company' in payload)
      || typeof payload.company !== 'string'
      || !('filings' in payload)
      || !Array.isArray(payload.filings)
    ) {
      setAnalysis(null)
      setScreen({
        kind: 'invalid',
        message: 'Expected a JSON object with a company name and a filings array.',
      })
      return
    }
    if (payload.filings.length === 0) {
      setAnalysis(null)
      setScreen({
        kind: 'empty',
        message: 'This company has no filings in the supplied JSON.',
      })
      return
    }

    setScreen({ kind: 'loading', message: `Analyzing ${name}…` })
    setAnalysis(null)
    try {
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text,
      })
      if (response.status === 413) {
        setScreen({
          kind: 'too-large',
          message: 'This request is larger than the 1 MB analysis limit.',
        })
        return
      }
      const result: unknown = await response.json()
      if (!response.ok) {
        const detail =
          typeof result === 'object' && result !== null && 'detail' in result
            ? String(result.detail)
            : 'The filings could not be analyzed.'
        setScreen({
          kind: 'invalid',
          message: detail,
        })
        return
      }
      setAnalysisVersion((version) => version + 1)
      setAnalysis(result as Analysis)
      setSourceName(name)
      setScreen({ kind: 'ready' })
    } catch {
      setScreen({
        kind: 'error',
        message: 'The analysis service could not be reached. Check that the API is running.',
      })
    }
  }

  useEffect(() => {
    let active = true
    async function loadDefault() {
      try {
        const response = await fetch('/filings.json')
        if (!response.ok) {
          throw new Error('The supplied filings file could not be loaded.')
        }
        const text = await response.text()
        if (active) await analyzeText(text, 'Supplied filings')
      } catch {
        if (active) {
          setScreen({
            kind: 'error',
            message: 'The supplied filings could not be loaded. Try uploading a JSON file.',
          })
        }
      }
    }
    void loadDefault()
    return () => {
      active = false
    }
  }, [])

  async function handleUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    if (file.size > MAX_BODY_BYTES) {
      setAnalysis(null)
      setScreen({
        kind: 'too-large',
        message: 'This file is larger than the 1 MB analysis limit.',
      })
      return
    }
    try {
      await analyzeText(await file.text(), file.name)
    } catch {
      setAnalysis(null)
      setScreen({
        kind: 'invalid',
        message: 'The selected file could not be read. Choose a valid JSON file.',
      })
    }
  }

  const flaggedIds = useMemo(
    () =>
      new Set(
        analysis?.issues
          .filter((issue) => issue.severity === 'review')
          .flatMap((issue) => issue.filing_ids ?? []) ?? [],
      ),
    [analysis],
  )

  const chartPoints = useMemo<ChartPoint[]>(
    () =>
      (analysis?.accounts_by_year ?? []).map((year) => {
        const filing = year.selected_filing_id
          ? analysis?.filings.find(
              (candidate) =>
                candidate.id === year.selected_filing_id
                && candidate.financial_year === year.financial_year
                && candidate.form.toLowerCase() === 'accounts',
            )
          : undefined
        return {
          year,
          filing,
          revenue: filingMoney(filing, 'revenue') ?? null,
          profit: filingMoney(filing, 'profit') ?? null,
        }
      }),
    [analysis],
  )

  const latestPoint = [...chartPoints]
    .reverse()
    .find((point) => point.year.status === 'reported' && point.filing)
  const reportedAccountsCount = analysis?.accounts_by_year.filter(
    (year) => year.status === 'reported',
  ).length ?? 0
  const summarySentences = analysis ? summaryStory(chartPoints, analysis) : []

  async function resetToDefault() {
    setScreen({ kind: 'loading', message: 'Loading the supplied company filings…' })
    try {
      const response = await fetch('/filings.json')
      if (!response.ok) throw new Error('Unable to load supplied filings.')
      await analyzeText(await response.text(), 'Supplied filings')
    } catch {
      setAnalysis(null)
      setScreen({
        kind: 'error',
        message: 'The supplied filings could not be loaded. Try uploading a JSON file.',
      })
    }
  }

  return (
    <main className="page-shell" ref={shellRef}>
      <header className="site-header">
        <a className="wordmark" href="/" aria-label="FileSure home">
          <span className="wordmark-mark" aria-hidden="true">F</span>
          <span>filesure</span>
        </a>
        <span className="header-note">A clearer view of company filings</span>
      </header>

      <section className="intro" aria-labelledby="page-title">
        <p className="eyebrow">COMPANY HISTORY</p>
        <h1 id="page-title" className="break-anywhere">
          {analysis?.company ?? 'Understand the story behind the filings'}
        </h1>
        <p className="intro-copy">
          A plain-English view of the records, with gaps and items to check kept visible.
        </p>
        <div className="upload-row">
          <label className="upload-button">
            <span>Upload JSON</span>
            <input
              type="file"
              accept=".json,application/json"
              onChange={(event) => void handleUpload(event)}
            />
          </label>
          <span className="source-name break-anywhere" title={sourceName}>
            Showing: {sourceName}
          </span>
          {analysis && sourceName !== 'Supplied filings' ? (
            <button className="text-button" type="button" onClick={() => void resetToDefault()}>
              Use supplied data
            </button>
          ) : null}
        </div>
      </section>

      {analysis && screen.kind === 'ready' ? (
        <section className="metric-grid" aria-label="Company at a glance">
          <MetricCard
            label="Filings analysed"
            value={analysis.filings.length}
            format={(value) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(value)}
            detail="Unique records"
          />
          <MetricCard
            label="Accounts years"
            value={reportedAccountsCount}
            format={(value) => `${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(value)} ${value === 1 ? 'year' : 'years'}`}
            detail="With a selected filing"
          />
          <MetricCard
            label="Latest revenue"
            value={latestPoint?.revenue ?? undefined}
            format={formatMoney}
            detail={latestPoint?.year.financial_year ?? 'No accounts value'}
          />
          <MetricCard
            label="Latest profit"
            value={latestPoint?.profit ?? undefined}
            format={formatMoney}
            detail={latestPoint?.year.financial_year ?? 'No accounts value'}
          />
        </section>
      ) : null}

      {screen.kind !== 'ready' ? (
        <section className={`state-card state-card--${screen.kind}`} role={screen.kind === 'loading' ? 'status' : 'alert'}>
          {screen.kind === 'loading' ? <span className="loading-spinner" aria-hidden="true" /> : null}
          <div>
            <h2>
              {screen.kind === 'loading' ? 'One moment' :
                screen.kind === 'empty' ? 'No filings to show' :
                  screen.kind === 'too-large' ? 'File is too large' :
                    screen.kind === 'invalid' ? 'Check this JSON' : 'Could not load filings'}
            </h2>
            <p className="long-text">{screen.message}</p>
          </div>
        </section>
      ) : null}

      {analysis && screen.kind === 'ready' ? (
        <div className="dashboard">
          <section className="summary-card panel scroll-reveal" data-reveal aria-labelledby="summary-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">AT A GLANCE</p>
                <h2 id="summary-title">The short version</h2>
              </div>
              <span className="currency-tag">Amounts in INR</span>
            </div>
            <div className="summary-story">
              {summarySentences.map((sentence, index) => (
                <p key={index}>{sentence}</p>
              ))}
            </div>
            <p className="summary-caveat">
              This describes the supplied filings only; it does not assume the record is complete.
            </p>
          </section>

          <section className="panel scroll-reveal" data-reveal aria-labelledby="chart-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">THE NUMBERS</p>
                <h2 id="chart-title">Revenue and profit</h2>
              </div>
              <span className="section-aside">
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-block',
                    width: 8,
                    height: 8,
                    marginRight: 6,
                    borderRadius: '50%',
                    backgroundColor: '#c47726',
                  }}
                />
                Orange = needs checking
              </span>
            </div>
            <Chart key={analysisVersion} points={chartPoints} flaggedIds={flaggedIds} />
            {chartPoints.some((point) => point.filing) ? (
              <div className="value-list">
                {chartPoints.map((point) => point.filing ? (
                  <div className="value-row" key={point.year.financial_year}>
                    <span className="value-year">{point.year.financial_year}</span>
                    <span className="value-cell">
                      Revenue{' '}
                      <strong className={flaggedIds.has(point.filing.id) ? 'flagged-value' : ''}>
                        {formatMoney(point.revenue ?? undefined)}
                      </strong>
                    </span>
                    <span className="value-cell">
                      Profit{' '}
                      <strong className={flaggedIds.has(point.filing.id) ? 'flagged-value' : ''}>
                        {formatMoney(point.profit ?? undefined)}
                      </strong>
                    </span>
                    <span className="value-filing">Filing {point.filing.id}</span>
                  </div>
                ) : null)}
              </div>
            ) : null}
          </section>

          <section className="panel scroll-reveal" data-reveal aria-labelledby="timeline-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">YEAR BY YEAR</p>
                <h2 id="timeline-title">Accounts timeline</h2>
              </div>
              <span className="section-aside">
                {chartPoints.length} {chartPoints.length === 1 ? 'year' : 'years'}
              </span>
            </div>
            <ol className="timeline">
              {analysis.accounts_by_year.map((year) => {
                const selected = year.selected_filing_id
                  ? analysis.filings.find(
                      (filing) =>
                        filing.id === year.selected_filing_id
                        && filing.financial_year === year.financial_year
                        && filing.form.toLowerCase() === 'accounts',
                    )
                  : undefined
                const yearFilings = analysis.filings.filter(
                  (filing) =>
                    filing.financial_year === year.financial_year
                    && filing.form.toLowerCase() === 'accounts',
                )
                const flagged = yearFilings.some((filing) => flaggedIds.has(filing.id))

                return (
                  <li
                    className={`timeline-item${year.status === 'missing' ? ' timeline-item--gap' : ''}`}
                    key={year.financial_year}
                    data-reveal
                  >
                    <span className="timeline-marker" aria-hidden="true" />
                    <article className="timeline-card">
                      <div className="timeline-heading">
                        <h3>{year.financial_year}</h3>
                        {year.status === 'missing' ? (
                          <span className="status-pill status-pill--gap">Gap in supplied data</span>
                        ) : year.status === 'ambiguous' ? (
                          <span className="status-pill status-pill--review">More than one filing</span>
                        ) : flagged ? (
                          <span className="status-pill status-pill--review">Check values</span>
                        ) : (
                          <span className="status-pill status-pill--reported">Accounts filed</span>
                        )}
                      </div>
                      {selected ? (
                        <div className="timeline-values">
                          <div><span>Revenue</span><strong className={flagged ? 'flagged-value' : ''}>{formatMoney(filingMoney(selected, 'revenue'))}</strong></div>
                          <div><span>Profit</span><strong className={flagged ? 'flagged-value' : ''}>{formatMoney(filingMoney(selected, 'profit'))}</strong></div>
                          <div><span>Filing ID</span><strong>{selected.id}</strong></div>
                        </div>
                      ) : year.status === 'missing' ? (
                        <p className="muted-copy">No accounts filing found for this year. This is a gap, not zero revenue.</p>
                      ) : (
                        <p className="muted-copy">
                          No filing was selected automatically. Review the IDs: {year.filing_ids.join(', ')}.
                        </p>
                      )}
                      <p className="annual-return-note">
                        {year.annual_return_status === 'present'
                          ? `Annual return in supplied data: ${year.annual_return_ids.join(', ')}`
                          : 'No annual return found in supplied data for this year.'}
                      </p>
                      {yearFilings.length > 1 ? (
                        <details className="original-records">
                          <summary>See all account filings and original values</summary>
                          <ul>
                            {yearFilings.map((filing, index) => (
                              <li key={`${filing.id}-${filing.source_indices[0]}-${index}`}>
                                <strong>{filing.id}</strong>
                                {filing.id === year.selected_filing_id ? ' · selected' : ''}
                                {typeof filing.original.note === 'string' ? ` · ${filing.original.note}` : ''}
                                <span>
                                  {' '}Original: revenue {String(filing.original.revenue ?? 'not reported')} {String(filing.original.unit ?? '')},
                                  {' '}profit {String(filing.original.profit ?? 'not reported')}.
                                </span>
                                <span className="normalized-copy">
                                  {' '}Normalized: revenue {formatMoney(filingMoney(filing, 'revenue'))},
                                  {' '}profit {formatMoney(filingMoney(filing, 'profit'))}.
                                </span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </article>
                  </li>
                )
              })}
            </ol>
            {analysis.accounts_years_without_annual_return.length > 0 ? (
              <p className="annual-summary">
                Years with accounts but no annual return in these records:{' '}
                <strong>{analysis.accounts_years_without_annual_return.join(', ')}</strong>
              </p>
            ) : null}
          </section>

          <section className="checks-section" aria-labelledby="checks-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">REVIEW NOTES</p>
                <h2 id="checks-title">Things to check</h2>
              </div>
              <span className="section-aside">{analysis.issues.length} flagged</span>
            </div>
            {analysis.issues.length === 0 ? (
              <p className="no-issues panel">No issues were flagged in the supplied records.</p>
            ) : (
              <ul className="issue-list">
                {analysis.issues.map((issue, index) => {
                  const ids = [...new Set([
                    ...(issue.filing_ids ?? []),
                    ...(issue.supporting_filing_ids ?? []),
                  ])]
                  return (
                    <li
                      className={`issue-card ${severityClass(issue.severity)} scroll-reveal`}
                      key={`${issue.code}-${index}`}
                      data-reveal
                    >
                      <span className={`issue-icon${issue.severity === 'info' ? ' issue-icon--info' : ''}`} aria-hidden="true">
                        {issue.severity === 'info' ? 'i' : '!'}
                      </span>
                      <div className="issue-content">
                        <span className={`severity-label ${severityClass(issue.severity)}`}>
                          {severityLabel(issue.severity)}
                        </span>
                        <p className="issue-title">{issueTitle(issue.code)}</p>
                        <p className="issue-summary">{issueSummary(issue)}</p>
                        {issue.message && issue.message !== issueSummary(issue) ? (
                          <details className="issue-evidence">
                            <summary>Why this was flagged</summary>
                            <ExpandableText text={issue.message} />
                          </details>
                        ) : null}
                        {issue.financial_year ? (
                          <p className="issue-year">Financial year {issue.financial_year}</p>
                        ) : null}
                        <div className="filing-tags" aria-label="Related filing IDs">
                          {ids.map((id) => (
                            <span className="filing-tag" key={id}>{id}</span>
                          ))}
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {analysis.accounts_years_without_annual_return.length > 0 ? (
              <div className="annual-check panel">
                <p className="issue-title">Annual returns not found</p>
                <p className="long-text">
                  Accounts filings are present for {analysis.accounts_years_without_annual_return.join(', ')},
                  {' '}but no annual return for those years appears in the supplied records.
                </p>
              </div>
            ) : null}
          </section>
          <footer className="page-footer">
            Analysis based only on {analysis.filings.length} unique filing record{analysis.filings.length === 1 ? '' : 's'} from {sourceName}.
          </footer>
        </div>
      ) : null}
    </main>
  )
}

function issueTitle(code: string) {
  const titles: Record<string, string> = {
    filing_id_collision: 'These filing IDs have different details',
    duplicate_filing_deduplicated: 'The same filing appeared more than once',
    revenue_outlier: 'Revenue changed sharply',
    loan_filing_order_conflict: 'The loan dates appear out of sequence',
    multiple_accounts_without_revision: 'More than one accounts filing needs review',
  }
  return titles[code] ?? 'Filing needs review'
}

function issueSummary(issue: AnalysisIssue) {
  switch (issue.code) {
    case 'filing_id_collision':
      return 'The same ID is attached to different records. Both versions are kept so you can compare them.'
    case 'duplicate_filing_deduplicated':
      return 'These records match after date cleanup, so one appears in the timeline. The original occurrences remain available.'
    case 'revenue_outlier':
      return 'Revenue is at least 10 times higher or lower than the previous available accounts year. Neither reported value has been changed.'
    case 'loan_filing_order_conflict':
      return 'A matching repayment has an earlier filed date than its registration. Nearby filing IDs add context, but this does not prove any date is wrong.'
    case 'multiple_accounts_without_revision':
      return 'Several accounts filings exist, but none is marked “Revised”. No version was chosen automatically.'
    default:
      return issue.message ?? 'Review the linked filings and compare them with the original records.'
  }
}

export default App
