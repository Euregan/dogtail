#!/usr/bin/env node
// dogtail — watch a Datadog dashboard in your terminal: lays widgets out on the dashboard grid,
// charts timeseries with asciichart, and redraws in place on a refresh loop.
// Auth via env or .env: DD_API_KEY, DD_APP_KEY, DD_SITE (default datadoghq.com, e.g. datadoghq.eu).

import asciichart from "asciichart";

// Datadog stores each widget request as v2 query objects (metrics/spans/errors/logs/…) + formulas.
// We forward them to /api/v2/query/timeseries, which is why RawQuery keeps unknown extra keys
// (compute/search/group_by/indexes/storage) — they're preserved through the spread at runtime.
type RawQuery = {
  name?: string;
  query?: string;
  search?: { query?: string };
  compute?: { aggregation?: string; metric?: string };
};
type Unit = "bytes" | "time_ns" | "count" | undefined;
type Formula = { formula: string; alias?: string };
type Request = {
  q?: string; // legacy classic metric query string
  queries?: RawQuery[];
  formulas?: Formula[];
  aggregator?: string;
  sort?: { order_by?: { index?: number; order?: string }[] };
  order?: string;
  request_type?: string; // "data_projection" for point-plot scatters of raw events
  query?: { query_string?: string };
  projection?: { dimensions?: { column?: string; dimension?: string }[] };
};

type YAxis = { include_zero?: boolean; min?: string; max?: string };
type WidgetDefinition = {
  title?: string;
  type?: string;
  widgets?: Widget[];
  requests?: Request[];
  yaxis?: YAxis;
};

type Widget = {
  definition?: WidgetDefinition;
  layout?: { x: number; y: number; width: number; height: number };
};

type TemplateVariable = { name: string; default?: string };
type Dashboard = {
  title: string;
  widgets?: Widget[];
  template_variables?: TemplateVariable[];
};

// v1 metric series (classic q) and the normalized shape everything renders from
type Series = {
  pointlist: [number, number | null][];
  scope?: string;
  expression?: string;
  metric?: string;
};
type V2Attributes = {
  series?: { group_tags?: string[] }[];
  times?: number[];
  values?: (number | null)[][];
};
type V2Timeseries = { data?: { attributes?: V2Attributes } };

type Sort = { column: number; order?: string };
type WidgetSpec = {
  title: string;
  type?: string;
  requests: Request[];
  sort?: Sort;
  yaxis?: YAxis;
  unit: Unit;
};
type QueryResult = { series: Series[]; aggregator?: string; label?: string };
type Box = { left: number; top: number; width: number; height: number };
type Leaf = WidgetSpec & { box: Box };
type GroupLabel = { title: string; box: Box };
type Placement = { leaves: Leaf[]; groups: GroupLabel[] };
// format = unit-aware value formatter; sumBuckets = true for counts (sum over time, don't average)
type RenderContext = {
  width: number;
  height: number;
  sort?: Sort;
  yaxis?: YAxis;
  format: (n: number) => string;
  sumBuckets: boolean;
};
type Renderer = (results: QueryResult[], ctx: RenderContext) => string[];

// --- pure helpers (unit-tested in --selftest) --------------------------------

// bucket-downsample to a target width (never upsamples); sum for counts, else average
const downsample = (data: number[], width: number, sum = false): number[] => {
  if (data.length <= width) return data;
  const out: number[] = [];
  for (let i = 0; i < width; i++) {
    const start = Math.floor((i * data.length) / width);
    const end = Math.floor(((i + 1) * data.length) / width);
    const slice = data.slice(start, Math.max(end, start + 1));
    const total = slice.reduce((a, b) => a + b, 0);
    out.push(sum ? total : total / slice.length);
  }
  return out;
};

const seriesLabel = (s: Series): string =>
  s.scope || s.expression || s.metric || "series";
const pts = (s: Series): number[] =>
  s.pointlist.map((p) => p[1]).filter((v): v is number => v != null);

const AGGREGATORS: Record<string, (p: number[]) => number> = {
  avg: (p) => p.reduce((a, b) => a + b, 0) / p.length,
  sum: (p) => p.reduce((a, b) => a + b, 0),
  min: (p) => Math.min(...p),
  max: (p) => Math.max(...p),
  last: (p) => p[p.length - 1],
};
const aggregate = (points: number[], aggregator?: string): number =>
  (AGGREGATORS[aggregator ?? ""] ?? AGGREGATORS.avg)(points);

// human-readable magnitude with SI suffixes (1.49e9 -> "1.49G") — far easier to read on an axis
// than scientific notation, for bytes/nanoseconds/counts alike
const SUFFIX = ["p", "n", "µ", "m", "", "k", "M", "G", "T", "P"]; // index = group + 4
const trim = (x: number): string => {
  const s = x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
};
const fmt = (n: number): string => {
  if (!Number.isFinite(n)) return String(n);
  if (n === 0) return "0";
  const sign = n < 0 ? "-" : "";
  let x = Math.abs(n),
    group = 0;
  while (x >= 1000 && group < 5) {
    x /= 1000;
    group++;
  }
  while (x < 1 && group > -4) {
    x *= 1000;
    group--;
  }
  let mantissa = trim(x); // rounding can push the mantissa to 1000 (e.g. 999999 -> 999.999 -> "1000"); roll over
  if (mantissa === "1000" && group < 5) {
    mantissa = "1";
    group++;
  }
  return sign + mantissa + (SUFFIX[group + 4] ?? "");
};

const fmtBytes = (n: number): string => fmt(n) + "B"; // decimal SI: 1.58e9 -> "1.58GB"
const fmtDuration = (ns: number): string => {
  const abs = Math.abs(ns);
  if (abs >= 1e9) return trim(ns / 1e9) + "s";
  if (abs >= 1e6) return trim(ns / 1e6) + "ms";
  if (abs >= 1e3) return trim(ns / 1e3) + "µs";
  return trim(ns) + "ns";
};
const formatterFor = (unit: Unit): ((n: number) => string) =>
  unit === "bytes" ? fmtBytes : unit === "time_ns" ? fmtDuration : fmt;

// the API returns no unit metadata for these metrics, so infer from the query text
const detectUnit = (req: Request): Unit => {
  const queries = req.queries ?? [];
  const text = queries
    .map((q) => (q.query ?? "") + " " + (q.compute?.metric ?? ""))
    .join(" ")
    .toLowerCase();
  const aggregations = queries
    .map((q) => q.compute?.aggregation ?? "")
    .join(" ")
    .toLowerCase();
  if (text.includes("@duration")) return "time_ns"; // only spans store duration in ns; metric "latency" fields vary
  if (/memory|heap|\brss\b|byte|cache|storage|size|mem\./.test(text))
    return "bytes";
  if (/count|cardinality/.test(aggregations) || text.includes(".as_count("))
    return "count";
  return undefined;
};

const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

// "30m" | "4h" | "2d" | "1w" -> seconds; a bare number is hours (back-compat). null if unparseable.
const UNIT_SECONDS: Record<string, number> = {
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};
const parseDuration = (text: string): number | null => {
  const match = /^(\d+(?:\.\d+)?)([mhdw]?)$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * (UNIT_SECONDS[match[2]] ?? UNIT_SECONDS.h);
};

// dashboard queries embed template vars ($scope, $env, …); the query API can't expand them,
// so substitute each with the variable's default ("*" means "all", a valid tag filter)
const buildExpander = (
  vars: TemplateVariable[] = [],
): ((q: string) => string) => {
  const subs = vars.map((v) => ({
    token: new RegExp(
      "\\$" + v.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w-])",
      "g",
    ),
    value: v.default && v.default !== "*" ? v.default : "*",
  }));
  return (q) =>
    subs.reduce((s, { token, value }) => s.replace(token, value), q);
};

const expandQuery = (q: RawQuery, expand: (s: string) => string): RawQuery => ({
  ...q,
  ...(q.query != null ? { query: expand(q.query) } : {}),
  ...(q.search?.query != null
    ? { search: { ...q.search, query: expand(q.search.query) } }
    : {}),
});

// read a projected span column (e.g. "@duration") from a span event's custom attributes
const spanValue = (custom: Record<string, unknown>, column: string): number => {
  const key = column.startsWith("@") ? column.slice(1) : column;
  if (custom[key] != null) return Number(custom[key]);
  const nested = key
    .split(".")
    .reduce<unknown>(
      (o, k) =>
        o && typeof o === "object"
          ? (o as Record<string, unknown>)[k]
          : undefined,
      custom,
    );
  return nested != null ? Number(nested) : NaN;
};

// strip the facet prefix from group-tag labels: "resource_name:getUser" -> "getUser"
const dimensionValue = (label: string): string =>
  label
    .split(", ")
    .map((t) => (t.includes(":") ? t.slice(t.indexOf(":") + 1) : t))
    .join(", ");

// normalize a v2 timeseries response into our Series[]; label by group tags, else formula alias
const parseV2 = (
  attrs: V2Attributes | undefined,
  formulas: Formula[],
): Series[] => {
  const times = attrs?.times ?? [];
  return (attrs?.series ?? []).map((s, i) => ({
    scope: s.group_tags?.length
      ? s.group_tags.join(", ")
      : (formulas[i]?.alias ?? formulas[i]?.formula ?? `series ${i}`),
    pointlist: times.map((t, j): [number, number | null] => [
      t,
      attrs?.values?.[i]?.[j] ?? null,
    ]),
  }));
};

// sort table rows ([label, values]) by a column and direction, nulls always last
const sortRows = (
  rows: [string, (number | null)[]][],
  column: number,
  order?: string,
): [string, (number | null)[]][] => {
  const dir = order === "asc" ? 1 : -1;
  return rows.sort((a, b) => {
    const av = a[1][column],
      bv = b[1][column];
    if (av == null) return 1;
    if (bv == null) return -1;
    return (av - bv) * dir;
  });
};

// resolve asciichart min/max from the widget's yaxis config (respects fixed bounds + include_zero)
const yAxisBounds = (
  yaxis: YAxis | undefined,
  data: number[],
): { min?: number; max?: number } => {
  const parse = (v?: string) =>
    v != null && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined;
  const out: { min?: number; max?: number } = {
    min: parse(yaxis?.min),
    max: parse(yaxis?.max),
  };
  if (yaxis?.include_zero && data.length) {
    out.min = Math.min(0, out.min ?? Math.min(...data));
    out.max = Math.max(0, out.max ?? Math.max(...data));
  }
  return out;
};

// visible length / truncation ignoring SGR escape codes, so fixed-width cells stay aligned in color
const visLen = (str: string): number =>
  str.replace(/\x1b\[[0-9;]*m/g, "").length;
const truncAnsi = (str: string, width: number): string => {
  let out = "",
    visible = 0,
    i = 0;
  while (i < str.length && visible < width) {
    const escape =
      str[i] === "\x1b" ? /^\x1b\[[0-9;]*m/.exec(str.slice(i)) : null;
    if (escape) {
      out += escape[0];
      i += escape[0].length;
      continue;
    }
    out += str[i++];
    visible++;
  }
  return out;
};
const fitCell = (str: string, width: number): string => {
  const t = truncAnsi(str, width);
  return t + " ".repeat(Math.max(0, width - visLen(t))) + "\x1b[0m";
};

// a piece of the frame at a 1-based (row, col); live mode positions each with a cursor move,
// snapshot mode assembles them into full-width rows for piping
type Segment = { row: number; col: number; text: string };
const composeRows = (segments: Segment[]): string[] => {
  const maxRow = Math.max(0, ...segments.map((s) => s.row));
  const rows: string[] = [];
  for (let r = 1; r <= maxRow; r++) {
    let line = "",
      cursor = 1;
    for (const seg of segments
      .filter((s) => s.row === r)
      .sort((a, b) => a.col - b.col)) {
      if (seg.col > cursor) {
        line += " ".repeat(seg.col - cursor);
        cursor = seg.col;
      }
      line += seg.text;
      cursor += visLen(seg.text);
    }
    rows.push(line);
  }
  return rows;
};

// --- dashboard parsing & grid layout -----------------------------------------

const parseDefinition = (def: WidgetDefinition): WidgetSpec => {
  let sort: Sort | undefined;
  for (const req of def.requests ?? []) {
    if (req.sort?.order_by?.[0])
      sort = {
        column: req.sort.order_by[0].index ?? 0,
        order: req.sort.order_by[0].order,
      };
    else if (req.order) sort = { column: 0, order: req.order };
  }
  const unit = (def.requests ?? [])
    .map(detectUnit)
    .find((u) => u !== undefined);
  return {
    title: def.title || def.type || "widget",
    type: def.type,
    requests: def.requests ?? [],
    sort,
    yaxis: def.yaxis,
    unit,
  };
};

type Cell = { widget: Widget; x: number; y: number; cw: number; ch: number };
const gridOf = (widgets: Widget[]): Cell[] => {
  if (widgets.every((w) => w.layout)) {
    return widgets.map((w) => ({
      widget: w,
      x: w.layout!.x,
      y: w.layout!.y,
      cw: w.layout!.width,
      ch: w.layout!.height,
    }));
  }
  const cols = Math.max(1, Math.ceil(Math.sqrt(widgets.length)));
  return widgets.map((w, i) => ({
    widget: w,
    x: i % cols,
    y: Math.floor(i / cols),
    cw: 1,
    ch: 1,
  }));
};

const GUTTER_X = 2,
  GUTTER_Y = 1; // blank columns/rows left between adjacent widgets

// recursively scale grid coords into terminal cells; groups reserve their top row for a title and nest
const place = (
  widgets: Widget[] | undefined,
  box: Box,
  acc: Placement = { leaves: [], groups: [] },
): Placement => {
  const cells = gridOf(widgets ?? []);
  const gridW = Math.max(1, ...cells.map((c) => c.x + c.cw));
  const gridH = Math.max(1, ...cells.map((c) => c.y + c.ch));
  for (const { widget, x, y, cw, ch } of cells) {
    const left = box.left + Math.round((x / gridW) * box.width);
    const right = box.left + Math.round(((x + cw) / gridW) * box.width);
    const top = box.top + Math.round((y / gridH) * box.height);
    const bottom = box.top + Math.round(((y + ch) / gridH) * box.height);
    // shrink the right/bottom edges to leave a gutter; neighbours still start at the full boundary
    const cellBox: Box = {
      left,
      top,
      width: Math.max(1, right - left - GUTTER_X),
      height: Math.max(1, bottom - top - GUTTER_Y),
    };
    const def = widget.definition ?? {};
    if (def.widgets?.length) {
      acc.groups.push({ title: def.title ?? "", box: cellBox });
      place(
        def.widgets,
        {
          left,
          top: top + 1,
          width: cellBox.width,
          height: Math.max(1, cellBox.height - 1),
        },
        acc,
      );
    } else {
      acc.leaves.push({ ...parseDefinition(def), box: cellBox });
    }
  }
  return acc;
};

// --- renderers: each returns lines bounded to its box ------------------------

const CHART_COLORS = [
  asciichart.blue,
  asciichart.green,
  asciichart.yellow,
  asciichart.magenta,
  asciichart.cyan,
  asciichart.red,
];
const NO_DATA = ["\x1b[2m(no data)\x1b[0m"];
const AXIS_WIDTH = 9; // fixed y-label column so labels stay readable and plot width is deterministic

const renderTimeseries: Renderer = (
  results,
  { width, height, yaxis, format, sumBuckets },
) => {
  const series = results
    .flatMap((r) => r.series)
    .map(pts)
    .filter((p) => p.length)
    .slice(0, 8);
  if (!series.length) return NO_DATA;
  const data = series.map((p) =>
    downsample(p, Math.max(5, width - AXIS_WIDTH - 1), sumBuckets),
  );
  try {
    const chart = asciichart.plot(data.length === 1 ? data[0] : data, {
      height: Math.max(1, height - 1),
      format: (x: number) => format(x).padStart(AXIS_WIDTH),
      colors: data.map((_, i) => CHART_COLORS[i % CHART_COLORS.length]),
      ...yAxisBounds(yaxis, data.flat()),
    });
    return chart.split("\n");
  } catch {
    return [`\x1b[2m~ ${format(series[0][series[0].length - 1])}\x1b[0m`]; // flat series → asciichart divides by zero
  }
};

// scatter: bin (x=time, y=value) points into a grid, shade cells by point density
const DENSITY = " ·:+*#@";
const renderPointPlot: Renderer = (results, { width, height, format }) => {
  const points = results
    .flatMap((r) => r.series)
    .flatMap((s) => s.pointlist)
    .filter((p): p is [number, number] => p[0] != null && p[1] != null);
  if (!points.length) return NO_DATA;
  const plotWidth = Math.max(5, width - AXIS_WIDTH - 1);
  const plotHeight = Math.max(1, height - 1);
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1]);
  const minX = Math.min(...xs),
    rangeX = Math.max(...xs) - minX || 1;
  const minY = Math.min(...ys),
    maxY = Math.max(...ys),
    rangeY = maxY - minY || 1;
  const grid = Array.from({ length: plotHeight }, () =>
    new Array<number>(plotWidth).fill(0),
  );
  for (const [x, y] of points) {
    const col = Math.min(
      plotWidth - 1,
      Math.floor(((x - minX) / rangeX) * plotWidth),
    );
    const row = Math.min(
      plotHeight - 1,
      Math.floor(((maxY - y) / rangeY) * plotHeight),
    ); // high values at top
    grid[row][col]++;
  }
  const maxCount = Math.max(...grid.flat()) || 1;
  return grid.map((cells, r) => {
    const label = (
      r === 0 ? format(maxY) : r === plotHeight - 1 ? format(minY) : ""
    ).padStart(AXIS_WIDTH);
    const dots = cells
      .map((c) =>
        c === 0
          ? " "
          : DENSITY[
              Math.min(
                DENSITY.length - 1,
                Math.ceil((c / maxCount) * (DENSITY.length - 1)),
              )
            ],
      )
      .join("");
    return `\x1b[2m${label}\x1b[0m \x1b[36m${dots}\x1b[0m`;
  });
};

const renderToplist: Renderer = (
  results,
  { width, height, format, sumBuckets },
) => {
  const rows = results
    .flatMap(({ series, aggregator }) =>
      series.map((s) => ({
        label: dimensionValue(seriesLabel(s)),
        value: aggregate(pts(s), sumBuckets ? "sum" : aggregator),
      })),
    )
    .filter((r) => Number.isFinite(r.value))
    .sort((a, b) => b.value - a.value)
    .slice(0, height);
  if (!rows.length) return NO_DATA;
  const max = Math.max(...rows.map((r) => Math.abs(r.value))) || 1;
  const labelWidth = Math.min(20, Math.max(...rows.map((r) => r.label.length)));
  const barWidth = Math.max(3, width - labelWidth - 12);
  return rows.map(
    ({ label, value }) =>
      `${label.slice(0, labelWidth).padEnd(labelWidth)} ${"█".repeat(Math.round((Math.abs(value) / max) * barWidth))} \x1b[2m${format(value)}\x1b[0m`,
  );
};

const renderQueryValue: Renderer = (
  results,
  { height, format, sumBuckets },
) => {
  const p = results[0].series[0] ? pts(results[0].series[0]) : [];
  const line = `  \x1b[1m${p.length ? format(aggregate(p, sumBuckets ? "sum" : results[0].aggregator)) : "no data"}\x1b[0m`;
  return [
    ...Array<string>(Math.max(0, Math.floor((height - 1) / 2))).fill(""),
    line,
  ];
};

const renderTable: Renderer = (
  results,
  { width, height, sort, format, sumBuckets },
) => {
  const rowMap = new Map<string, (number | null)[]>();
  results.forEach(({ series, aggregator }, col) => {
    for (const s of series) {
      const key = seriesLabel(s);
      if (!rowMap.has(key))
        rowMap.set(key, Array<number | null>(results.length).fill(null));
      const p = pts(s);
      if (p.length)
        rowMap.get(key)![col] = aggregate(p, sumBuckets ? "sum" : aggregator);
    }
  });
  if (!rowMap.size) return NO_DATA;
  const labelWidth = Math.min(
    20,
    Math.max(...[...rowMap.keys()].map((k) => k.length)),
  );
  const colWidth = Math.max(
    6,
    Math.floor((width - labelWidth) / results.length),
  );
  const cell = (text: string | number) =>
    String(text)
      .slice(0, colWidth - 1)
      .padStart(colWidth);
  const header =
    "\x1b[2m" +
    " ".repeat(labelWidth) +
    results.map((r) => cell(r.label ?? "")).join("") +
    "\x1b[0m";
  const body = sortRows([...rowMap], sort?.column ?? 0, sort?.order ?? "desc")
    .slice(0, height - 1)
    .map(
      ([label, vals]) =>
        label.slice(0, labelWidth).padEnd(labelWidth) +
        vals.map((v) => cell(v == null ? "-" : format(v))).join(""),
    );
  return [header, ...body];
};

const RENDERERS: Record<string, Renderer> = {
  toplist: renderToplist,
  treemap: renderToplist, // proportional breakdown → ranked bars in a terminal
  query_value: renderQueryValue,
  table: renderTable,
  query_table: renderTable,
  point_plot: renderPointPlot,
  scatterplot: renderPointPlot,
};

const renderCell = (leaf: Leaf, results: QueryResult[]): string[] => {
  const title = `\x1b[36m${leaf.title}\x1b[0m`;
  const supported = leaf.requests.some(
    (r) => r.queries?.length || r.q || r.request_type === "data_projection",
  );
  const body = !supported
    ? ["\x1b[2m(widget type not supported)\x1b[0m"]
    : (RENDERERS[leaf.type ?? ""] ?? renderTimeseries)(results, {
        width: leaf.box.width,
        height: Math.max(1, leaf.box.height - 1),
        sort: leaf.sort,
        yaxis: leaf.yaxis,
        format: formatterFor(leaf.unit),
        sumBuckets: leaf.unit === "count",
      });
  const lines = [title, ...body].slice(0, leaf.box.height);
  while (lines.length < leaf.box.height) lines.push("");
  return lines;
};

// --- terminal I/O ------------------------------------------------------------

const ALT_ON = "\x1b[?1049h\x1b[?25l"; // enter alternate screen buffer + hide cursor
const ALT_OFF = "\x1b[?25h\x1b[?1049l";

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  // snapshot: render one frame to stdout as plain rows and exit (auto-on when piped)
  const snapshot = args.includes("--snapshot") || !process.stdout.isTTY;
  const [dashId, rangeArg = "1h", refreshArg = "30"] = args.filter(
    (a) => !a.startsWith("--"),
  );
  if (!dashId) {
    console.error(
      "usage: dogtail <dashboard_id> [range=1h] [refresh_seconds=30] [--snapshot]   (range e.g. 30m, 4h, 2d, 1w)",
    );
    process.exit(1);
  }
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file; rely on real env */
  }
  const { DD_API_KEY, DD_APP_KEY, DD_SITE = "datadoghq.com" } = process.env;
  if (!DD_API_KEY || !DD_APP_KEY) {
    console.error(
      "set DD_API_KEY and DD_APP_KEY (and DD_SITE if not datadoghq.com)",
    );
    process.exit(1);
  }
  const rangeSeconds = parseDuration(rangeArg);
  if (rangeSeconds == null) {
    console.error(`bad range "${rangeArg}" — use e.g. 30m, 4h, 2d, 1w`);
    process.exit(1);
  }
  const refreshMs = (Number(refreshArg) || 0) * 1000;

  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const r = await fetch(`https://api.${DD_SITE}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "DD-API-KEY": DD_API_KEY,
        "DD-APPLICATION-KEY": DD_APP_KEY,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok)
      throw new Error(
        `${r.status} ${r.statusText}: ${(await r.text()).slice(0, 200)}`,
      );
    return (await r.json()) as T; // deserialization boundary: trusted Datadog API shape
  };

  const dash = await api<Dashboard>(`/api/v1/dashboard/${dashId}`);
  const expand = buildExpander(dash.template_variables);

  // point-plot: raw span events as (timestamp, projected column) pairs for a scatter
  const fetchProjection = async (
    query: string,
    column: string | undefined,
    from: number,
    to: number,
  ): Promise<Series[]> => {
    if (!column) return [];
    const res = await api<{
      data?: {
        attributes?: {
          custom?: Record<string, unknown>;
          start_timestamp?: string | number;
        };
      }[];
    }>("/api/v2/spans/events/search", {
      data: {
        type: "search_request",
        attributes: {
          filter: {
            from: new Date(from * 1000).toISOString(),
            to: new Date(to * 1000).toISOString(),
            query,
          },
          sort: "timestamp",
          page: { limit: 1000 },
        },
      },
    });
    const pointlist: [number, number | null][] = [];
    (res.data ?? []).forEach((d, i) => {
      const y = spanValue(d.attributes?.custom ?? {}, column);
      if (!Number.isFinite(y)) return;
      const t = d.attributes?.start_timestamp;
      const x = typeof t === "number" ? t : Date.parse(String(t ?? ""));
      pointlist.push([Number.isFinite(x) ? x : i, y]);
    });
    return pointlist.length ? [{ scope: column, pointlist }] : [];
  };

  // one widget request -> normalized Series[], via the v2 unified query API (metrics/spans/errors/logs/…)
  const fetchRequest = async (
    req: Request,
    from: number,
    to: number,
  ): Promise<Series[]> => {
    if (req.request_type === "data_projection" && req.query?.query_string) {
      const dimensions = req.projection?.dimensions ?? [];
      const column = (
        dimensions.find((d) => d.dimension === "y") ?? dimensions[0]
      )?.column;
      return fetchProjection(expand(req.query.query_string), column, from, to);
    }
    if (req.queries?.length) {
      const queries = req.queries.map((q) => expandQuery(q, expand));
      const formulas = req.formulas?.length
        ? req.formulas
        : queries.map((q) => ({ formula: q.name ?? "" }));
      const res = await api<V2Timeseries>("/api/v2/query/timeseries", {
        data: {
          type: "timeseries_request",
          attributes: { from: from * 1000, to: to * 1000, queries, formulas },
        },
      });
      return parseV2(res.data?.attributes, formulas);
    }
    if (req.q) {
      const res = await api<{ series?: Series[] }>(
        `/api/v1/query?from=${from}&to=${to}&query=${encodeURIComponent(expand(req.q))}`,
      );
      return res.series ?? [];
    }
    return [];
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  let barTimer: ReturnType<typeof setInterval> | undefined;
  const cleanup = () => {
    if (timer) clearInterval(timer);
    if (barTimer) clearInterval(barTimer);
    process.stdout.write(ALT_OFF);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  };

  // the reverse-video header; shows "updating" while fetching, else counts down to the next refresh
  let nextRefreshAt = 0;
  let lastStatus = "";
  let updating = false;
  const barText = (cols: number): string => {
    const state = updating
      ? "  —  ⟳ updating…"
      : snapshot || refreshMs <= 0
        ? ""
        : `  —  next ${Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000))}s`;
    const keys = snapshot ? "" : "  —  r refresh · q quit";
    const bar = ` ${dash.title}  —  last ${rangeArg}  —  ${new Date().toLocaleTimeString()}${lastStatus}${state}${keys} `;
    return `\x1b[7m${fitCell(bar, cols)}\x1b[0m`;
  };

  const banner = (text: string) => {
    const cols = process.stdout.columns || 80,
      rows = process.stdout.rows || 24;
    process.stdout.write(
      `\x1b[2J\x1b[${Math.floor(rows / 2)};1H${fitCell(" ".repeat(Math.max(0, Math.floor((cols - text.length) / 2))) + text, cols)}`,
    );
  };

  // fetch data and lay the whole frame out into positioned segments (shared by both modes)
  const buildFrame = async (
    cols: number,
    rows: number,
  ): Promise<Segment[] | null> => {
    const { leaves, groups } = place(dash.widgets, {
      left: 0,
      top: 0,
      width: cols,
      height: rows - 1,
    });
    if (!leaves.length) return null;

    const to = Math.floor(Date.now() / 1000);
    const from = to - rangeSeconds;
    const errors: string[] = [];
    const resultsByLeaf = new Map<Leaf, QueryResult[]>();
    await Promise.all(
      leaves.map(async (leaf) => {
        resultsByLeaf.set(
          leaf,
          await Promise.all(
            leaf.requests.map(async (req): Promise<QueryResult> => {
              try {
                return {
                  series: await fetchRequest(req, from, to),
                  aggregator: req.aggregator,
                  label: req.formulas?.[0]?.alias,
                };
              } catch (e) {
                errors.push(errorMessage(e));
                return {
                  series: [],
                  aggregator: req.aggregator,
                  label: req.formulas?.[0]?.alias,
                };
              }
            }),
          ),
        );
      }),
    );

    lastStatus = errors.length
      ? `  —  \x1b[31m${errors.length} error(s): ${errors[0]}\x1b[0m\x1b[7m`
      : "";
    updating = false; // data's in — header flips from "updating" back to the countdown
    const segments: Segment[] = [{ row: 1, col: 1, text: barText(cols) }];
    for (const g of groups)
      segments.push({
        row: g.box.top + 2,
        col: g.box.left + 1,
        text: fitCell(`\x1b[1m${g.title}\x1b[0m`, g.box.width),
      });
    for (const leaf of leaves) {
      renderCell(leaf, resultsByLeaf.get(leaf) ?? []).forEach((line, i) => {
        const row = leaf.box.top + 2 + i;
        if (row <= rows)
          segments.push({
            row,
            col: leaf.box.left + 1,
            text: fitCell(line, leaf.box.width),
          });
      });
    }
    return segments;
  };

  if (snapshot) {
    const segments = await buildFrame(
      process.stdout.columns || 180,
      process.stdout.rows || 50,
    );
    process.stdout.write(
      segments
        ? composeRows(segments).join("\n") + "\n"
        : "This dashboard has no renderable widgets.\n",
    );
    return;
  }

  const draw = async () => {
    const cols = process.stdout.columns || 80,
      rows = process.stdout.rows || 24;
    if (
      !place(dash.widgets, { left: 0, top: 0, width: cols, height: rows - 1 })
        .leaves.length
    ) {
      banner("This dashboard has no renderable widgets.");
      return;
    }
    updating = true;
    process.stdout.write(`\x1b[1;1H${barText(cols)}`);
    const segments = await buildFrame(cols, rows);
    process.stdout.write(
      "\x1b[2J" +
        (segments ?? [])
          .map((s) => `\x1b[${s.row};${s.col}H${s.text}`)
          .join(""),
    );
  };

  const tick = () => {
    nextRefreshAt = refreshMs > 0 ? Date.now() + refreshMs : 0;
    return draw().catch((e) => {
      cleanup();
      console.error(errorMessage(e));
      process.exit(1);
    });
  };

  process.on("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      cleanup();
      process.exit(0);
    });
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (d) => {
      const key = d.toString();
      if (d[0] === 3 || key === "q") {
        cleanup();
        process.exit(0);
      }
      if (key === "r") void tick();
    });
  }
  process.stdout.on("resize", () => void draw());

  process.stdout.write(ALT_ON);
  banner(`⏳ Loading “${dash.title}”…`);
  await tick();
  if (refreshMs > 0) {
    timer = setInterval(tick, refreshMs);
    // repaint just the header once a second so the countdown ticks between data refreshes
    barTimer = setInterval(
      () =>
        process.stdout.write(
          `\x1b[1;1H${barText(process.stdout.columns || 80)}`,
        ),
      1000,
    );
  }
};

// ponytail: inline self-check for the pure helpers (chart/layout are visual, checked by running it)
if (process.argv[2] === "--selftest") {
  const assert = (c: boolean, m: string) => {
    if (!c) throw new Error(m);
  };
  assert(
    downsample([1, 2, 3, 4], 2).join() === "1.5,3.5",
    "downsample averages buckets",
  );
  assert(
    downsample([1, 2, 3, 4], 2, true).join() === "3,7",
    "downsample sums buckets for counts",
  );
  assert(downsample([1, 2], 10).length === 2, "downsample never upsamples");
  assert(fmtBytes(1.58e9) === "1.58GB", "fmtBytes appends B");
  assert(
    fmtDuration(200e6) === "200ms" && fmtDuration(2.35e9) === "2.35s",
    "fmtDuration ns->ms/s",
  );
  assert(
    detectUnit({ queries: [{ query: "avg:otel.process.memory.rss{*}" }] }) ===
      "bytes",
    "detectUnit: memory -> bytes",
  );
  assert(
    detectUnit({
      queries: [{ compute: { aggregation: "pc90", metric: "@duration" } }],
    }) === "time_ns",
    "detectUnit: @duration -> time",
  );
  assert(
    detectUnit({ queries: [{ compute: { aggregation: "count" } }] }) ===
      "count",
    "detectUnit: count agg -> count",
  );
  assert(
    detectUnit({ queries: [{ query: "avg:system.cpu.user{*}" }] }) ===
      undefined,
    "detectUnit: plain metric -> none",
  );
  assert(
    detectUnit({
      queries: [{ query: "avg:mongodb.atlas.oplatencies.reads.avg{*}" }],
    }) === undefined,
    "detectUnit: metric latency is NOT assumed ns",
  );
  assert(aggregate([2, 4], "avg") === 3, "avg aggregator");
  assert(aggregate([2, 4], "sum") === 6, "sum aggregator");
  assert(aggregate([2, 4, 1], "last") === 1, "last aggregator");
  assert(
    aggregate([2, 4], "bogus") === 3,
    "unknown aggregator falls back to avg",
  );
  assert(fmt(1.49e9) === "1.49G", "fmt: SI giga suffix");
  assert(fmt(5.59e7) === "55.9M", "fmt: SI mega suffix");
  assert(fmt(722) === "722", "fmt: sub-thousand as-is");
  assert(fmt(-2048) === "-2.05k", "fmt: negative + kilo");
  assert(fmt(0) === "0" && fmt(0.005) === "5m", "fmt: zero and milli");
  assert(fmt(999999) === "1M", "fmt: rounds across scale up (not 1000k)");
  assert(fmt(999.99) === "1k", "fmt: sub-thousand rounds to 1k");
  assert(fmt(0.9999) === "1", "fmt: small rounding rolls back to 1");
  assert(
    fmt(1000) === "1k" && fmt(50000) === "50k",
    "fmt: exact kilo boundaries",
  );
  assert(
    seriesLabel({ pointlist: [], scope: "host:a", expression: "x" }) ===
      "host:a",
    "label prefers scope",
  );
  assert(
    pts({
      pointlist: [
        [0, 1],
        [1, null],
        [2, 3],
      ],
    }).join() === "1,3",
    "pts drops null points",
  );
  const rows = (): [string, (number | null)[]][] => [
    ["a", [1]],
    ["b", [3]],
    ["c", [2]],
    ["d", [null]],
  ];
  assert(
    sortRows(rows(), 0, "desc")
      .map((r) => r[0])
      .join() === "b,c,a,d",
    "desc sort, null last",
  );
  assert(
    sortRows(rows(), 0, "asc")
      .map((r) => r[0])
      .join() === "a,c,b,d",
    "asc sort, null last",
  );
  assert(parseDuration("30m") === 1800, "30m -> 1800s");
  assert(parseDuration("2d") === 172800, "2d -> 172800s");
  assert(parseDuration("6") === 21600, "bare number is hours");
  assert(parseDuration("nope") === null, "garbage -> null");
  const expand = buildExpander([
    { name: "scope", default: "*" },
    { name: "env", default: "prod" },
  ]);
  assert(
    expand("avg:cpu{$scope} by {$env}") === "avg:cpu{*} by {prod}",
    "expands vars, * for wildcard default",
  );
  assert(
    buildExpander()("avg:x{$scope}") === "avg:x{$scope}",
    "no vars -> query unchanged",
  );
  const up = (s: string) => s.toUpperCase();
  assert(
    expandQuery({ query: "a" }, up).query === "A",
    "expandQuery expands metric query",
  );
  assert(
    expandQuery({ search: { query: "b" } }, up).search?.query === "B",
    "expandQuery expands span search",
  );
  const parsed = parseV2(
    {
      times: [1000, 2000],
      series: [{ group_tags: ["svc:a"] }, { group_tags: [] }],
      values: [
        [1, 2],
        [3, 4],
      ],
    },
    [
      { formula: "q1", alias: "A" },
      { formula: "q2", alias: "B" },
    ],
  );
  assert(parsed[0].scope === "svc:a", "parseV2 labels by group tags");
  assert(parsed[1].scope === "B", "parseV2 falls back to formula alias");
  assert(pts(parsed[0]).join() === "1,2", "parseV2 builds pointlist values");
  assert(
    yAxisBounds({ include_zero: true }, [5, 8]).min === 0,
    "include_zero pulls min to 0",
  );
  assert(
    yAxisBounds({ min: "10", max: "90" }, [5]).max === 90,
    "fixed yaxis bounds parsed",
  );
  assert(
    yAxisBounds(undefined, [5]).min === undefined,
    "no yaxis -> auto bounds",
  );
  assert(
    spanValue({ duration: 5 }, "@duration") === 5,
    "spanValue reads flat custom key",
  );
  assert(
    spanValue({ a: { b: 3 } }, "@a.b") === 3,
    "spanValue traverses nested key",
  );
  assert(
    Number.isNaN(spanValue({}, "@missing")),
    "spanValue -> NaN when absent",
  );
  assert(
    dimensionValue("resource_name:getUser") === "getUser",
    "dimensionValue strips facet prefix",
  );
  assert(
    dimensionValue("k1:a, k2:b") === "a, b",
    "dimensionValue strips each tag",
  );
  const scatter = renderPointPlot(
    [
      {
        series: [
          {
            scope: "d",
            pointlist: [
              [0, 0],
              [10, 100],
            ],
          },
        ],
      },
    ],
    { width: 20, height: 5, format: fmt, sumBuckets: false },
  );
  assert(scatter.length === 4, "point plot fills body height (height-1)");
  assert(
    /[·:+*#@]/.test(scatter.join("")),
    "point plot renders density markers",
  );
  assert(visLen("\x1b[36mabc\x1b[0m") === 3, "visLen ignores ansi");
  assert(
    visLen(truncAnsi("\x1b[36mabcdef\x1b[0m", 3)) === 3,
    "truncAnsi keeps 3 visible chars",
  );
  const composed = composeRows([
    { row: 1, col: 1, text: "AB" },
    { row: 1, col: 5, text: "CD" },
    { row: 2, col: 3, text: "EF" },
  ]);
  assert(composed[0] === "AB  CD", "composeRows fills column gaps");
  assert(composed[1] === "  EF", "composeRows pads leading columns");
  console.log("selftest ok");
} else {
  main().catch((e) => {
    console.error(errorMessage(e));
    process.exit(1);
  });
}
