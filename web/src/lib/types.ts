import type { PerfCompareResult, PerfSeriesResult } from "./perf";
import type { MapPositionsResult } from "./maps";

/**
 * The analytics server's answers, as the explorer reads them. They mirror `analytics/src/queries/*.ts` and
 * `analytics/src/fleet/*` (a separate repo: copied, not imported). Keep them in step when a query changes.
 */

export type Device = "desktop" | "phone" | "tablet" | "console" | "vr" | "unknown";
export const DEVICES: Device[] = ["desktop", "phone", "tablet", "console", "vr", "unknown"];

/** What every query accepts (`analytics/src/sql/filters.ts`). */
export interface Filters {
	from?: string;
	to?: string;
	art?: string | string[];
	branch?: string | string[];
	channel?: string | string[];
	dev?: Device | Device[];
	players?: "new" | "returning";
	variant?: { experiment: string; variant: string | string[] };
	sexp?: string | string[];
	place?: number;
	/** Audience (player-level, from the players' join rows in the range): ISO country code(s). */
	country?: string | string[];
	/** Language code(s) without the region ("en"). */
	lang?: string | string[];
	age?: AccountAge | AccountAge[];
	prem?: boolean;
	/** Join source(s) (`from` of the join: direct, teleport, ...). */
	source?: string | string[];
}

/** The Roblox account-age buckets the framework sends on joins. */
export const ACCOUNT_AGES = ["<1d", "1-7d", "7-30d", "30-90d", "90-365d", "1-3y", "3y+"] as const;
export type AccountAge = (typeof ACCOUNT_AGES)[number];

export interface Rate {
	rate: number;
	count: number;
	of: number;
}

export interface OverviewDay {
	date: string;
	players: number;
	newPlayers: number;
	sessions: number;
	playtimeHours: number;
}

/** One step of a window of a day or less (1 min, 5 min or 1 h). */
export interface OverviewBucket {
	t: number;
	time: string;
	players: number;
	newPlayers: number;
	sessions: number;
	playtimeHours: number;
}

export interface OverviewResult {
	from: string;
	to: string;
	players: number;
	newPlayers: number;
	returningPlayers: number;
	sessions: number;
	events: number;
	playtimeHours: number;
	avgSessionMinutes: number;
	playtimePerPlayerMinutes: number;
	days: OverviewDay[];
	/** The chart step for the window (a day for windows over a day; older backends leave it out). */
	bucketMs?: number;
	/** Windows of a day or less: the same numbers per step, by the time a session started (empty steps left out). */
	buckets?: OverviewBucket[];
}

export interface RobloxResult {
	from: string;
	to: string;
	players: number;
	firstPlayBounce: Rate & { seconds: number };
	qualifiedPlays: Rate & { minutes: number };
	d1Retention: Rate;
	d7Retention: Rate;
	playtimePerUserMinutes: number;
	playDaysPerUser: number;
	payerConversion: Rate;
	robuxPerUser: number;
	robuxPerPayer: number;
	purchases: number;
}

export interface RetentionCohort {
	date: string;
	size: number;
	kept: Record<string, number | null>;
	keptPlayers: Record<string, number | null>;
	/** The day in progress (today, UTC), so far. Only that offset. */
	partial?: Record<string, number>;
	partialPlayers?: Record<string, number>;
	/** The day in progress, predicted at midnight UTC (same offsets as `partial`). */
	forecast?: Record<string, number>;
	forecastPlayers?: Record<string, number>;
}

/** How the in-progress cells are predicted: by when returners came back on the last complete days, or linearly. */
export interface RetentionForecast {
	method: "history" | "linear";
	/** The share of a day's returners back by this time of day (UTC), 0-1. */
	arrived: number;
	samples: number;
	lookbackDays: number;
}

export interface RetentionResult {
	from: string;
	to: string;
	days: number[];
	cohorts: RetentionCohort[];
	/** How much of today (UTC) is over, 0-1. */
	todayElapsed?: number;
	average: Record<string, number | null>;
	forecast?: RetentionForecast;
}

export type ChurnBucket = "active" | "at_risk" | "lapsing" | "churned";

/** One player of the `churn` query. */
export interface ChurnPlayer {
	pid: string;
	bucket: ChurnBucket;
	firstPlayed: string;
	lastPlayed: string;
	daysSince: number;
	/** Median days between play days; null with one play day. */
	usualGap: number | null;
	playDays: number;
	/** Play days in the last 14 days, and in the 14 before. */
	recentDays: number;
	priorDays: number;
	uid?: number;
	name?: string;
	displayName?: string;
	/** Owners only: the notification opt-in the backend learned (subscribed / not_subscribed), null when unknown. */
	optin?: string | null;
}

/** The `churn` query: churn risk from play patterns. */
export interface ChurnResult {
	from: string;
	to: string;
	asOf: string;
	players: number;
	buckets: { bucket: ChurnBucket; players: number; share: number }[];
	payers: Record<ChurnBucket, number>;
	bucket: ChurnBucket | null;
	list: ChurnPlayer[];
	total: number;
	more: number;
}

/** One cell of the `ltv` query: the cohort's numbers from its join day through day N. */
export interface LtvCell {
	/** Robux paid (gross). */
	robux: number;
	robuxPerPlayer: number;
	/** What the creator keeps per player (robuxPerPlayer x creatorShare). */
	revenuePerPlayer: number;
	payers: number;
	payerShare: number;
	/** Today (UTC), so far. */
	partial?: true;
	/** The average row: the new players it is weighted over. */
	players?: number;
}

export interface LtvCohort {
	date: string;
	size: number;
	/** offset -> numbers; null while that day hasn't started. */
	days: Record<string, LtvCell | null>;
}

/** The `ltv` query: revenue per join-day cohort. */
export interface LtvResult {
	from: string;
	to: string;
	days: number[];
	creatorShare: number;
	cohorts: LtvCohort[];
	average: Record<string, LtvCell | null>;
	todayElapsed: number;
}

export interface FunnelStep {
	step: number;
	label: string | null;
	reached: number;
	ofStart: number;
	fromPrevious: number;
	logged: number;
	medianSecondsFromStart: number | null;
}

export type FunnelResult =
	| { funnel: null; funnels: { name: string; players: number; events: number }[] }
	| { funnel: string; players: number; steps: FunnelStep[]; biggestDrop: { step: number; lost: number; share: number } | null };

/** The `playtime-funnel` query: players whose playtime reached each threshold (total in the range, or first session). */
export interface PlaytimeFunnelResult {
	measure: "total" | "first";
	players: number;
	sessionCapHours: number;
	steps: { seconds: number; label: string; reached: number; ofTotal: number; fromPrevious: number }[];
	biggestDrop: { seconds: number; lost: number; share: number } | null;
}

/** One player at a funnel step (the `funnel-players` query). */
export interface FunnelPlayer {
	pid: string;
	/** Logged funnels: when they reached the step (reached) or their last step (dropped). Null for playtime funnels. */
	at: string | null;
	/** Logged funnels: their furthest step and when they first logged it. */
	lastStep: number | null;
	lastStepAt: string | null;
	/** Playtime funnels: their playtime, seconds. */
	playtimeSeconds?: number;
	lastAt: string | null;
	uid?: number;
	name?: string;
	displayName?: string;
}

/** The `funnel-players` query: the players who reached (or dropped off at) one step; at most 200. */
export interface FunnelPlayers {
	funnel: string | null;
	measure: "total" | "first" | null;
	step: number;
	mode: "reached" | "dropped";
	total: number;
	more: number;
	players: FunnelPlayer[];
}

/** The `funnel-progress` query: how far given players got in each funnel. */
export interface FunnelProgress {
	pid: string;
	funnel: string;
	step: number;
	label: string | null;
	/** The furthest step's place among the funnel's steps (1-based), of how many. */
	reached: number;
	of: number;
	/** reached / of, 0-1. */
	share: number;
	/** When they first logged that furthest step (ISO). */
	reachedAt?: string;
}

export interface FunnelProgressResult {
	funnels: { name: string; steps: { step: number; label: string | null }[] }[];
	progress: FunnelProgress[];
}

export interface TimelineEvent {
	time: string;
	t: number;
	kind: string;
	name: string;
	sid: string;
	state: string | null;
	art: string;
	src: string | null;
	props: unknown;
}

export interface TimelineSession {
	sid: string;
	start: string;
	end: string;
	minutes: number;
	events: number;
	firstSession: boolean;
	art: string;
	dev: string | null;
}

export interface TimelineResult {
	pid: string;
	/** The UserId, when the server knows it. */
	uid?: number;
	sessions: TimelineSession[];
	events: TimelineEvent[];
	truncated: boolean;
}

export interface GraphNode {
	id: string;
	visits: number;
	players?: number;
	/** Total time in this state before moving on, ms (one session: all the time in it). */
	dwellMs: number;
	/** Top 5 custom / purchase / currency event names logged in this state. */
	events?: { kind: string; name: string; count: number }[];
	/** Funnel steps logged in this state. */
	steps?: { funnel: string; step: string; index: number | null; count: number; players: number }[];
}

/** One visit of a one-session graph, in order. */
export interface PathStep {
	step: number;
	state: string;
	at: string;
	ms: number;
}

export interface GraphEdge {
	from: string;
	to: string;
	count: number;
	players?: number;
	dwellMs: number;
	share: number;
}

export interface GraphData {
	kind: "player" | "flow";
	facet: string;
	pid?: string;
	/** One session's graph. */
	sid?: string;
	/** Key moments are nodes too (ids starting with "@"). */
	moments?: boolean;
	nodes: GraphNode[];
	edges: GraphEdge[];
	hiddenEdges: number;
	/** One session: the visits in order; ended = it's over (the path ends in left). */
	path?: PathStep[];
	ended?: boolean;
}

export type Facet = "all" | "zone" | "screen" | "activity";
export const FACETS: Facet[] = ["all", "zone", "screen", "activity"];

export interface VariantStats {
	variant: string;
	players: number;
	returned: { rate: number; count: number };
	payers: { rate: number; count: number };
	playtimeMinutes: number;
	robuxPerPlayer: number;
	sessionsPerPlayer: number;
}

export interface Comparison {
	variant: string;
	metric: "returned" | "payers" | "playtime" | "robux" | "sessions";
	control: number;
	value: number;
	diff: number;
	lift: number | null;
	sure: number;
	method: string;
	words: string;
	/** The test's own p-value, and Holm-corrected over the variants (what `sure` and `words` use). Older servers: absent. */
	pValue?: number;
	pAdjusted?: number;
	/** Smallest difference these group sizes find 80% of the time (absolute, the metric's unit); Infinity serializes as null. */
	mde?: number | null;
	mdeLift?: number | null;
	needed?: { control: number; variant: number } | null;
	/** Days more at the range's traffic until it can tell (0: it can now); null when it can't be told. */
	days?: number | null;
}

/** The sample ratio check of one experiment (the `experiment` query, player scope). */
export interface AssignmentCheck {
	variants: { variant: string; index: number | null; players: number }[];
	order: "game" | "names";
	variantCount: number | null;
	weights: number[] | null;
	weightsFrom: "settings" | "even" | null;
	srm: { expected: number[]; chi2: number | null; df: number; pValue: number; enough: boolean; mismatch: boolean } | null;
	note?: string;
}

/** POST /v1/experiments/<key>/change: the signed CLI command that applies the change (nothing is applied by the server). */
export interface ExperimentChangeRequest {
	action: "start" | "stop" | "split" | "settle" | "clear";
	weights?: number[];
	variant?: string;
	variants?: string[];
}

export interface PreparedExperimentChange {
	experiment: string;
	action: ExperimentChangeRequest["action"];
	command: string;
	dryRun: string;
	effect: string;
	notes: string[];
}

export type ExperimentResult =
	| { experiment: null; experiments: { experiment: string; variant: string; players: number; forced?: number; variantCount?: number | null }[] }
	| {
			experiment: string;
			scope: "player" | "server";
			control: string | null;
			variants: VariantStats[];
			comparisons: Comparison[];
			mixedPlayers: number;
			/** Players the settings forced (left out of the numbers). Older servers: absent. */
			forcedPlayers?: number;
			assignment?: AssignmentCheck | null;
			rangeDays?: number;
	  };

/** One experiment's override, as the server's settings file has it (GET /v1/experiments). */
export interface ExperimentOverride {
	active?: boolean;
	/** A weight per variant, in the game's order (the first is the control). */
	weights?: number[];
	/** Forced for everyone. */
	variant?: string;
}

export interface ExperimentOverrides {
	/** settings-file: from data/settings.json; none: no file or no experiments in it; unreadable: the file does not parse. */
	source: "settings-file" | "none" | "unreadable";
	experiments: Record<string, ExperimentOverride>;
}

/** One player in one variant of an experiment (GET /v1/experiments/<key>/players). */
export interface ExperimentPlayer {
	pid: string;
	variant: string;
	/** From the window's experiment rows: random (hash of the pid), forced (by the settings), or unknown (assigned before the window). */
	how: "random" | "forced" | "unknown";
	assignedAt: string | null;
	firstAt: string;
	lastAt: string;
	events: number;
	/** Seen in more than one variant in the window (one row per variant). */
	mixed: boolean;
	uid?: number;
	name?: string;
	displayName?: string;
}

export interface ExperimentPlayers {
	experiment: string;
	variant: string | null;
	variants: { variant: string; players: number; forced: number }[];
	total: number;
	more: number;
	players: ExperimentPlayer[];
}

export interface ConfusionResult {
	firstSessions: number;
	players: number;
	earlyLeave: { zone: string; sessions: number; early: number; share: number }[];
	screenLoops: { screen: string; sessions: number; loopSessions: number; share: number; opens: number }[];
	backAndForth: { a: string; b: string; sessions: number; flagged: number; share: number }[];
	recordings: {
		available: boolean;
		reason?: string;
		sessions?: number;
		failedSessions?: number;
		idle?: { zone: string; count: number; avgSeconds: number }[];
		cameraSpin?: { zone: string; count: number }[];
		repeatedClicks?: { button: string; count: number; avgPresses: number }[];
	};
}

// The Recordings page (first-session recordings: map layers, replay, quit autopsy, time to first action) ----------------

/** A map's top-down grid: x to the right, z down; `cell` studs per cell. */
export interface RecFrame {
	minX: number;
	minZ: number;
	maxX: number;
	maxZ: number;
	cell: number;
	cols: number;
	rows: number;
}

/** [column, row, count, average Y of the samples?] (recording layers carry the height; the 3D map uses it) */
export type RecCell = [number, number, number, number?];

export interface RecSampling {
	recorded: number;
	used: number;
	sampled: boolean;
	failed: number;
	capped: boolean;
	eventsCapped: boolean;
}

export interface RecMapLayer {
	id: string;
	label: string;
	source: "recording" | "events";
	count: number;
	sessions: number;
	values: { value: string; count: number }[];
	cells: RecCell[];
	/** Studs per cell when it isn't the frame's (positioned events with a finer `cell` option); same origin. */
	cell?: number;
	cellsCut: number;
	examples: string[];
}

export interface RecordingLayersResult {
	mapKey: string;
	/** `confirmed`: samples whose analytics zone named the map. */
	maps: { map: string; samples: number; confirmed?: number; sessions: number; events: number }[];
	/** Samples with any analytics zone (absent from older backends). */
	zoned?: number;
	map: string | null;
	frame: RecFrame | null;
	background: RecCell[];
	layers: RecMapLayer[];
	catalog: { kind: string; name: string; count: number }[];
	sampling: RecSampling;
	notes: string[];
}

export interface RecSessionSummary {
	sid: string;
	pid: string;
	art: string;
	dev: string;
	why: string | null;
	start: number;
	seconds: number;
	samples: number;
	inputs: number;
	maps: string[];
	signals: { idle: number; camera_spin: number; repeated_clicks: number };
	/** plans/36: the session has extended streams (tt-ext-1 rows). */
	extended?: boolean;
}

export interface RecordingSessionsResult {
	total: number;
	sessions: RecSessionSummary[];
	sampling: RecSampling;
}

export interface RecInput {
	t: number;
	type: string;
	target?: string;
	code?: number;
	processed?: boolean;
	/** Clicks and taps: the pointer's position across the viewport, 0..1 from the top left. */
	x?: number;
	y?: number;
}

// plans/36 extended recording (tt-ext-1) in the replay; times are ms after the replay's `start`, like the rest of it.

export type ExtRigKind = "none" | "R6" | "R15" | "other";

/** A model's look from its Look record: body colours (#rrggbb) and its clothing as set (e.g. `rbxassetid://123`). */
export interface ExtLook {
	/** Head, torso, left arm, right arm, left leg, right leg. */
	colors?: [string, string, string, string, string, string];
	shirt?: string;
	pants?: string;
	tshirt?: string;
	face?: string;
}

export interface ExtEntity {
	/** The replay's entity id: 0 = the recorded player (positions from `samples`), others 1.. (one per spawn). */
	e: number;
	kind: string;
	humanoid: boolean;
	/** Another player's character. */
	player: boolean;
	/** The model's extents (studs). */
	size: [number, number, number];
	from: number;
	/** null: until the end. */
	to: number | null;
	look?: ExtLook;
	/** [t, x, y, z, yaw (radians, 0 = facing -Z)], the spawn first. */
	moves: [number, number, number, number, number][];
}

export interface ExtAnim {
	e: number;
	track: number;
	/** The Animation's AnimationId as set, e.g. `rbxassetid://180426354`. */
	id: string;
	from: number;
	to: number | null;
	looped: boolean;
	/** The track's TimePosition when it started (s). */
	time: number;
	/** [t, speed, weight]: the play itself first, then every AnimAdjust. */
	adjust: [number, number, number][];
}

export interface ExtUiFields {
	/** AbsolutePosition / AbsoluteSize (px of the recorded viewport). */
	rect?: [number, number, number, number];
	/** AbsoluteRotation (degrees). */
	rotation?: number;
	/** Draw order among the visible nodes (a ScreenGui: its DisplayOrder). */
	order?: number;
	background?: { color: string; transparency: number };
	text?: string;
	textStyle?: {
		color: string;
		transparency: number;
		size: number;
		family: string;
		weight: number;
		/** 0 left / top, 1 centre, 2 right / bottom. */
		xAlign: number;
		yAlign: number;
		scaled: boolean;
		wrapped: boolean;
		rich: boolean;
		strokeTransparency: number;
		strokeColor: string;
	};
	image?: string;
	imageStyle?: { color: string; transparency: number; scaleType: number };
	imageRect?: { offset: [number, number]; size: [number, number]; slice: [number, number, number, number] };
	stroke?: { color: string; transparency: number; thickness: number };
	/** UICorner radius (px). */
	corner?: number;
	/** Reparented (changes only): the parent node's `i`, null for none. */
	parent?: number | null;
	clip?: boolean;
	/** UIGradient colour keypoints [time 0..1, #rrggbb] and Rotation (degrees). */
	gradient?: { keys: [number, string][]; rotation: number };
	/** UIGradient Transparency keypoints [time, transparency] (empty = opaque) and Offset (framework 0.7.3). */
	gradientAlpha?: { keys: [number, number][]; offset: [number, number] };
	/** CanvasGroup GroupTransparency and GroupColor3: multiply into the group and every descendant (framework 0.7.3). */
	group?: { transparency: number; color: string };
	/** A text node's UIScale product (framework 0.7.3; 1 when missing). textStyle.size already includes it. */
	textScale?: number;
	/** The instance's Name (framework 0.7.6); none when it is the class name. */
	name?: string;
}

/** UI classes (tt-ext-1): 0 ScreenGui, 1 Frame, 2 TextLabel, 3 TextButton, 4 TextBox, 5 ImageLabel, 6 ImageButton, 7 ScrollingFrame, 8 ViewportFrame, 9 CanvasGroup, 10 VideoFrame. */
export interface ExtUiNode {
	/** This node's index in `ui`. */
	i: number;
	cls: number;
	from: number;
	to: number | null;
	/** The parent node's `i` (null: a ScreenGui). */
	parent: number | null;
	/** Its fields when it appeared... */
	f: ExtUiFields;
	/** ...and their changes, in time order. */
	ch?: [number, ExtUiFields][];
}

export interface ExtendedReplay {
	/** tt-ext-1 rows read, chunks lost (decoding resumed at the next keyframe), records of unknown tags skipped. */
	chunks: number;
	gaps: number;
	skipped: number;
	/** A size cap was hit: the rest was left out. */
	truncated?: boolean;
	/** The first decode error (that segment's rest was skipped). */
	failed?: string;
	/** [t, viewport w, h, top inset (px), fov (degrees), fps] */
	view: [number, number, number, number, number, number][];
	/** AFK spans [from, to]; to null: until the end. */
	afk: [number, number | null][];
	/** Each entity's rig over time: kind and the Motor6D names Pose indexes. */
	rigs: { t: number; e: number; rig: ExtRigKind; joints: string[] }[];
	/** [t, entity, joint index (into its rig's joints), qx, qy, qz, qw]: Motor6D.Transform rotations. */
	poses: [number, number, number, number, number, number, number][];
	entities: ExtEntity[];
	anims: ExtAnim[];
	ui: ExtUiNode[];
}

export interface RecordingReplayResult {
	found: boolean;
	sid: string;
	pid?: string;
	job?: string;
	art?: string;
	dev?: string;
	why?: string | null;
	start?: number;
	duration?: number;
	gaps?: number;
	chunks?: number;
	/** [t ms, x, y, z, yaw (0 = facing -Z), lookY, character yaw, camera x, y, z] (the last four from plans/36 on) */
	samples?: [number, number | null, number | null, number | null, number | null, number | null, (number | null)?, (number | null)?, (number | null)?, (number | null)?][];
	/** Client fps over time (the session's `tech` / `client` rows): [t, fps]. */
	fps?: [number, number][];
	/** plans/36: the session's extended streams (tt-ext-1), null without them. */
	extended?: ExtendedReplay | null;
	/** The TypeTorch framework that recorded it (framework 0.7.4+ extended recordings); null when unknown. */
	framework?: string | null;
	inputs?: RecInput[];
	events?: { t: number; kind: string; name: string; state?: string | null; props?: Record<string, unknown> }[];
	signals?: { t: number; kind: "idle" | "camera_spin" | "repeated_clicks"; amount: number; target?: string; zone?: string }[];
	maps?: { t: number; map: string }[];
	map?: string;
	frame?: RecFrame | null;
	failed?: string;
}

export interface QuitAutopsyRow {
	reason: "screen" | "died" | "idle" | "dead_clicks" | "stuck" | "tutorial" | "place" | "none";
	value?: string;
	left: number;
	leftShare: number;
	stayed: number;
	stayedShare: number;
	lift: number | null;
	examples: string[];
}

export interface QuitAutopsyResult {
	windowSeconds: number;
	left: number;
	stayed: number;
	byWhy: { why: string; sessions: number }[];
	rows: QuitAutopsyRow[];
	sampling: RecSampling;
}

export type FirstActionKey = "move" | "screen" | "button" | "prompt" | "round";

export interface FirstActionStat {
	action: FirstActionKey;
	sessions: number;
	reached: number;
	share: number;
	median: number | null;
	p25: number | null;
	p75: number | null;
	histogram: { label: string; count: number }[];
	/** Sessions to replay: the slowest to reach it, and some that never did (older backends leave it out). */
	examples?: { slowest: string[]; never: string[] };
}

export interface FirstActionSplit {
	value: string;
	sessions: number;
	stats: { action: FirstActionKey; reached: number; share: number; median: number | null }[];
}

export interface FirstActionResult {
	sessions: number;
	stats: FirstActionStat[];
	byDevice: FirstActionSplit[];
	byBuild: FirstActionSplit[];
	sampling: RecSampling;
}

export interface TopEventsResult {
	events: { kind: string; name: string; count: number; players: number }[];
}

export interface PlayerSummary {
	pid: string;
	firstSeen: string;
	lastSeen: string;
	sessions: number;
	events: number;
	playtimeMinutes: number;
	/** Robux spent in the range (server-sent purchase rows, each once); 0 for none. Older backends leave it out. */
	robux?: number;
	newInRange: boolean;
	/** When their latest session in the range started. Older backends leave it out. */
	lastSessionStart?: string;
	/** The device of their latest session in the range (desktop, phone, tablet, console, vr, unknown). Older backends leave it out. */
	device?: string | null;
	/** The UserId, when the server knows it (identity rows). */
	uid?: number;
}

export interface PlayersResult {
	players: PlayerSummary[];
}

/** One bucket of a player's numbers (a UTC day; a minute, 5 minutes or an hour for windows up to a day); sessions count where they start. */
export interface PlayerBucket {
	start: string;
	sessions: number;
	minutes: number;
	robux: number;
	purchases: number;
}

export interface PlayerSessionRow {
	sid: string;
	start: string;
	end: string;
	minutes: number;
	events: number;
	firstSession: boolean;
	dev: string | null;
	art: string;
	/** The game server's JobId (newer backends). */
	job?: string | null;
	/** It has a first-session recording (newer backends; absent reads as no). */
	recorded?: boolean;
}

export interface PlayerPurchase {
	time: string;
	t: number;
	/** The purchase kind (`product`, `gamepass`, ...). */
	kind: string;
	product: string | null;
	robux: number | null;
	where: string | null;
	sid: string | null;
}

/** The `player-stats` query: one player's spending, playtime and sessions over the filter range. */
export interface PlayerStatsResult {
	pid: string;
	uid?: number;
	window: { from: string; to: string; bucket: "minute" | "5 minutes" | "hour" | "day"; bucketMs: number; days: number; clamped: boolean };
	totals: {
		sessions: number;
		events: number;
		playtimeMinutes: number;
		avgSessionMinutes: number;
		medianSessionMinutes: number;
		playtimePerDayMinutes: number;
		activeDays: number;
		robux: number;
		purchases: number;
		firstSeen: string | null;
		lastSeen: string | null;
	};
	series: PlayerBucket[];
	sessions: PlayerSessionRow[];
	sessionsTruncated: boolean;
	purchases: PlayerPurchase[];
	purchasesTruncated: boolean;
}

/** GET /v1/place: the game's name, live players and icon (asked from Roblox by the backend, cached 60 s). */
export type PlaceCardInfo =
	| { configured: false }
	| {
			configured: true;
			/** ok, partial (one of the two Roblox APIs answered), unavailable (Roblox didn't answer). */
			roblox: "ok" | "partial" | "unavailable";
			cached?: boolean;
			placeId: number | null;
			universeId: number | null;
			name: string | null;
			playing: number | null;
			/** "fleet": Roblox gave no count (it hides the game from the server's region), so it's the sum of our servers' heartbeats. */
			playingFrom?: "fleet";
			/** An https icon on *.rbxcdn.com. */
			icon: string | null;
			/** https://www.roblox.com/games/<placeId>, or null while the PlaceId isn't known. */
			url: string | null;
	  };

/** GET /v1/identity/<pid>/profile: the UserId and its Roblox names and headshot (looked up by the backend). */
export interface PlayerProfile {
	pid: string;
	linked: boolean;
	uid?: number;
	/** ok, partial (one of the two Roblox APIs answered), not-found, unavailable (Roblox didn't answer). */
	roblox?: "ok" | "partial" | "not-found" | "unavailable";
	cached?: boolean;
	name?: string | null;
	displayName?: string | null;
	avatar?: string | null;
}

/** One player's Roblox ban (Open Cloud user restriction), GET /v1/players/<pid>/bans. */
export interface BanState {
	active: boolean;
	start: string | null;
	/** Seconds; null = permanent while active. */
	durationSeconds: number | null;
	ends: string | null;
	displayReason: string | null;
	/** Owners only. */
	privateReason?: string | null;
	excludeAltAccounts: boolean;
	inherited: boolean;
	updated: string | null;
}

export interface BanLog {
	time: string | null;
	/** true = banned, false = unbanned. */
	active: boolean;
	/** One place, or null for the whole experience. */
	placeId: number | null;
	start: string | null;
	durationSeconds: number | null;
	displayReason: string | null;
	excludeAltAccounts: boolean;
	/** A session without sensitive:read gets "hidden". */
	by: { kind: "user"; uid: number } | { kind: "script" } | { kind: "unknown" } | { kind: "hidden" };
	privateReason?: string | null;
}

/** POST /v1/players/<pid>/ban. */
export interface BanRequest {
	/** null = permanent. */
	durationSeconds: number | null;
	/** Shown to the player. */
	displayReason: string;
	privateReason?: string;
	/** true = their alt accounts are left alone. */
	excludeAltAccounts: boolean;
	/** The UserId the confirmation named. */
	uid: number;
}

/** The answer of a ban or unban: the new state, without the private reason. */
export interface BanChanged {
	ok: true;
	pid: string;
	uid: number;
	current: BanState | null;
}

export interface PlayerBans {
	pid: string;
	linked: boolean;
	configured?: boolean;
	owner?: boolean;
	uid?: number;
	current?: BanState | null;
	history?: BanLog[];
	more?: boolean;
	readAt?: string;
	stale?: boolean;
}

export interface ValueCount {
	value: string;
	events: number;
	lastSeen: string;
}

export interface ValuesResult {
	branch: ValueCount[];
	art: ValueCount[];
	channel: ValueCount[];
	dev: ValueCount[];
}

export interface EventRow {
	time: string;
	t: number;
	kind: string;
	name: string;
	pid: string | null;
	sid: string | null;
	job: string;
	state: string | null;
	art: string;
	branch: string | null;
	dev: string | null;
	src: string | null;
	props: unknown;
}

export interface EventsResult {
	events: EventRow[];
}

/**
 * A retention rate over a window of cohort days, and how much of it the data covers: `complete`, `partial` (the events
 * start inside the window, on `dataFrom`) or `none` (they start after it, or there are none: `dataFrom` null).
 */
export interface Retention extends Rate {
	cohortFrom: string;
	cohortTo: string;
	history: "complete" | "partial" | "none";
	dataFrom: string | null;
}

/** The Roblox page's numbers, as Creator Hub defines them (README "Roblox parity"). */
export interface BenchmarkPeriod {
	/** First day 00:00 UTC, and the end of the last full day (exclusive). */
	from: string;
	to: string;
	players: number;
	newUsers: number;
	dau: number;
	/** Distinct players in the 30 UTC days ending on the period's last day. */
	mau: number;
	sessions: number;
	/** Per day playtime / sessions, the mean of the days. */
	avgSessionMinutes: number | null;
	/** Per day playtime / DAU, the mean of the days. */
	avgPlaytimeMinutes: number | null;
	d1Retention: Retention;
	d7Retention: Retention;
	d30Retention: Retention;
	/** rate = the mean of daily paying DAU / DAU; count / of = payer-days / player-days. */
	payerConversion: Rate;
	arppu: number | null;
	arpdau: number | null;
	/** Robux spent (prices); revenue = robux x creatorShare. */
	robux: number;
	revenue: number;
	playThrough: Rate & { minutes: number };
}

export interface BenchmarksResult {
	days: number;
	creatorShare: number;
	current: BenchmarkPeriod;
	previous: BenchmarkPeriod;
}

export interface RealtimeWindow {
	/** Sessions that started in the window (players, newPlayers, running and playtime go by start too). */
	sessions: number;
	players: number;
	newPlayers: number;
	running: number;
	playtimeMinutes: number;
	playtimePerPlayer: number | null;
	/**
	 * Average length of the sessions that ended in the window (a leave row, or no event for 10 minutes), first to last
	 * event, the start may be before the window: counted when they end, as Creator Hub's Session time chart does.
	 */
	avgSessionMinutes: number | null;
	clientErrors: number;
	errorsPerSession: number | null;
	clientFps: number | null;
	serverMemoryMb: number | null;
}

export interface RealtimeResult {
	hours: number;
	current: RealtimeWindow;
	previous: RealtimeWindow;
	ccu: { now: number; series: { hour: string; avg: number; peak: number }[]; currentAvg: number; previousAvg: number; currentPeak: number; previousPeak: number };
	/** Concurrent players by device class, from sessions: live now, and per hour the average and peak minute. */
	devices: { now: Record<string, number>; names: string[]; series: { hour: string; avg: Record<string, number>; peak: Record<string, number> }[] };
}

// First-play bounce (query first-play-bounce) -----------------------------------------------------------------------

export interface BounceCount {
	/** bounced / firstSessions, 0-1; null when there were none. */
	rate: number | null;
	bounced: number;
	firstSessions: number;
}

export interface FirstPlayBounceBucket extends BounceCount {
	t: number;
	time: string;
	byDevice: Record<string, BounceCount>;
}

export interface FirstPlayBounceSummary extends BounceCount {
	/** The unweighted mean of the non-empty buckets' rates (Creator Hub's headline). */
	dailyMean: number | null;
	byDevice: Record<string, BounceCount & { dailyMean: number | null }>;
	/** First sessions still running in the period (not counted). */
	running: number;
}

export interface FirstPlayBounceResult {
	from: string;
	to: string;
	bounceSeconds: number;
	bucketMinutes: number;
	/** Device classes with first sessions in the period, busiest first. */
	devices: string[];
	buckets: FirstPlayBounceBucket[];
	summary: FirstPlayBounceSummary;
	previous: FirstPlayBounceSummary;
	truncated: boolean;
}

// Session time explorer (query session-time) -------------------------------------------------------------------------

export interface SessionTimeDevice {
	sessions: number;
	avgMinutes: number | null;
	playtimeMinutes: number;
}

export interface SessionTimeBucket {
	/** Bucket start (unix ms and ISO). */
	t: number;
	time: string;
	sessions: number;
	/** Weighted average length of the sessions counted in the bucket; null when empty. */
	avgMinutes: number | null;
	/** The unweighted mean of the device averages (unknown left out); null when empty. */
	robloxTotal: number | null;
	playtimeMinutes: number;
	players: number;
	playtimePerPlayer: number | null;
	byDevice: Record<string, SessionTimeDevice>;
}

export interface SessionTimeSummary {
	sessions: number;
	players: number;
	avgMinutes: number | null;
	medianMinutes: number | null;
	/** Mean over non-empty buckets of robloxTotal (Creator Hub's headline). */
	robloxHeadline: number | null;
	/** Mean over non-empty buckets of the weighted average. */
	weightedMinuteMean: number | null;
	playtimeMinutes: number;
	playtimePerPlayer: number | null;
	running: number;
}

export interface SessionTimeResult {
	from: string;
	to: string;
	bucketMinutes: number;
	mergeGapMinutes: number;
	by: "end" | "start";
	devices: string[];
	buckets: SessionTimeBucket[];
	summary: SessionTimeSummary;
	previous: SessionTimeSummary;
	histogram: { label: string; fromSeconds: number; toSeconds: number | null; count: number }[];
	truncated: boolean;
}

export interface TrendValues {
	newUsers: number;
	dau: number;
	sessionMinutes: number | null;
	playtimeMinutes: number | null;
	robux: number;
	revenue: number;
	d1: number | null;
}

export interface TrendsResult {
	from: string;
	to: string;
	window: number;
	/** 24 (days), 12 or 6. */
	bucketHours?: number;
	creatorShare: number;
	sources: string[];
	/** `date`: YYYY-MM-DD for days, the bucket's ISO start for 6 / 12 h; `partial`: the running bucket. */
	days: { date: string; partial?: boolean; total: TrendValues; bySource: Record<string, TrendValues> }[];
}

export interface EconomyDay {
	date: string;
	earned: number;
	spent: number;
	net: number;
	/** The net added up from the range start to the end of this day (games log flows, not balances). */
	balance: number;
	players: number;
	activePlayers: number;
	earnedPerActive: number;
}

export interface EconomyFlow {
	reason: string;
	amount: number;
	rows: number;
	players: number;
	share: number;
}

export interface EconomyResult {
	from: string;
	to: string;
	currency: string | null;
	currencies: { currency: string; rows: number; earned: number; spent: number; players: number }[];
	totals: {
		earned: number;
		spent: number;
		net: number;
		rows: number;
		players: number;
		earners: number;
		spenders: number;
		activePlayers: number;
		earnedPerActive: number;
		spentPerActive: number;
		avgNetPerPlayer: number;
		medianNetPerPlayer: number;
		sinkRatio: number;
	};
	days: EconomyDay[];
	sources: EconomyFlow[];
	sinks: EconomyFlow[];
}

// Experience notifications (plans/29) ------------------------------------------------------------------------------------

/** One step set of the notify-funnel query. Rates are 0-1: open = opened / sent, played = played / opened, return = returnedD1 / players. */
export interface NotifyFunnelCounts {
	wants: number;
	planned: number;
	/** Real sends (not dry runs, not tests). */
	sent: number;
	dry: number;
	tests: number;
	players: number;
	opened: number;
	/** Opened and played at least a minute. */
	played: number;
	returnedD1: number;
	/** Never opened, came back within 24 h. */
	assisted: number;
	openRate: number;
	playedRate: number;
	returnRate: number;
}

export interface NotifyFunnelResult {
	from: string;
	to: string;
	kind: string | null;
	kinds: (NotifyFunnelCounts & { kind: string })[];
	days: (NotifyFunnelCounts & { date: string; kind: string })[];
	daily: (NotifyFunnelCounts & { date: string })[];
	totals: NotifyFunnelCounts;
}

export interface NotifyOptinCounts {
	checks: number;
	canPrompt: number;
	errors: number;
	shown: number;
	closed: number;
	shownRate: number;
	avgShownSecs: number | null;
}

export interface NotifyOptinResult {
	from: string;
	to: string;
	totals: NotifyOptinCounts & { subscribed: number; notSubscribed: number };
	/**
	 * Per spot. `shownPlayers`: players whose last prompt in the range was shown here; `subscribed` / `notSubscribed`: of
	 * those, their latest inferred answer in the range; `subscribedRate` = subscribed / shownPlayers. Absent on older servers.
	 */
	byWhere: (NotifyOptinCounts & { where: string; shownPlayers?: number; subscribed?: number; notSubscribed?: number; subscribedRate?: number })[];
	days: (NotifyOptinCounts & { date: string; subscribed: number; notSubscribed: number })[];
}

export interface NotifyQueueHour {
	hour: string;
	planned: number;
	sent: number;
	dry: number;
	failed: number;
	rateLimited: number;
	skipped: number;
}

export interface NotifyQueueFailure {
	kind: string;
	http: number | null;
	code: string;
	failures: number;
	final: number;
	sends: number;
	lastAt: string | null;
}

export interface NotifyQueueResult {
	from: string;
	to: string;
	kind: string | null;
	totals: { planned: number; sent: number; dry: number; failed: number; final: number; rateLimited: number; skipped: number; last429At: string | null };
	hours: NotifyQueueHour[];
	planned: { kind: string; why: string; planned: number }[];
	skipped: { kind: string; why: string; skipped: number }[];
	failures: NotifyQueueFailure[];
}

/** GET /v1/notify/status (owners / admin only). Times are unix ms. */
export interface NotifyStatus {
	enabled: boolean;
	dryRun: boolean;
	rate: number;
	clock: "rolling24" | "utc_day";
	configured: { universe: boolean; apiKey: boolean };
	keys: { current: boolean; previous: boolean; since: number | null };
	/** `text`: the template's text (at most 99 characters, with {placeholders}) when known. */
	kinds: { kind: string; enabled: boolean; template: boolean; pending: number; halted?: "bad_template"; text?: string }[];
	/** Per-kind stops (a bad template), plus a kind-less `{ why: "auth" }` when Roblox refused the Open Cloud key (every send stopped). */
	halted: NotifyHalt[];
	/** Every send stopped: Roblox refused the Open Cloud key (401 / 403). Null while sending is allowed. */
	haltedAll?: { why: "auth"; at: number } | null;
	/** Game-supplied templates Roblox said don't exist. */
	haltedTemplates?: { template: string; at: number }[];
	/** Hours after which a player's presence counts as stale. */
	presenceStaleHours?: number;
	/** Rows waiting in the durable outbox (to the events). */
	outbox?: number;
	/** Rows the outbox dropped (full). */
	rowsDropped?: number;
	queue: { pending: number; due1h: number; sending: number };
	bucket: { rate: number; tokens: number; last429At: number | null };
	sends24h: { sent: number; failed: number; dry: number };
	mutes: number;
	/** Whether a notifications config has been pushed. */
	config: boolean;
	/** Roblox's opt-in endpoint: asked before sends and to fill the opt-in list. scope missing = opt-in is learned from sends' answers. */
	optinCheck?: { on: boolean; scope: "ok" | "missing" | "unknown"; at: number | null; error: string | null };
	/** Sends Roblox holds for later (scheduleTime), rolled-back ones waiting for their cancel, and a scheduling refusal. */
	scheduled?: { pending: number; cancelQueue: number; off: { why: string; at: number; until: number } | null };
	/** The last release kinds fanned out by a deploy / promote, and what a rollback cancelled. */
	releases?: NotifyRelease[];
}

export interface NotifyRelease {
	seq: number;
	kind: string;
	branch: string;
	artifact: string | null;
	deployKind: string;
	at: number;
	intents: number;
	cancelledAt: number | null;
	cancelWhy: string | null;
	cancelledIntents: number;
	cancelledSends: number;
	cancelQueued: number;
	cancelFailed: number;
}

export type NotifyHalt = { kind: string; why: "bad_template"; at: number } | { kind?: undefined; why: "auth"; at: number };

/** GET /v1/notify/user?uid=|pid=|name= (owners): one player's notifications. Times are unix ms except `events.rows[].at` (ISO). */
export interface NotifyUserState {
	optin: "subscribed" | "not_subscribed" | null;
	optinAt: number | null;
	muteUntil: number | null;
	muted: boolean;
	online: boolean;
	presenceAt: number | null;
	lastSeen: number | null;
	leftAt: number | null;
	unopened: number;
	backoffAt: number | null;
	cappedUntil: number | null;
	nextCheck: number | null;
	busy: string | null;
}

export interface NotifyUserSend {
	nid: string;
	kind: string;
	status: "planned" | "sending" | "sent" | "dry" | "failed" | "cancelled";
	test: boolean;
	plannedAt: number | null;
	sentAt: number | null;
	http: number | null;
	code: string | null;
	try: number;
	openedAt: number | null;
	playedSecs: number | null;
	category: string | null;
	/** The per-player view only (GET /v1/notify/user): what the send was planned with and Roblox's answer. */
	template?: string | null;
	params?: unknown;
	data?: string | null;
	robloxId?: string | null;
	/** Roblox's refusal text on a failed send (its message + details), sends since 2026-11-08 */
	error?: string | null;
	/** The request body the send posts, without the signed launch data */
	request?: unknown;
}

export interface NotifyUserIntent {
	kind: string;
	key: string;
	status: "pending" | "sent" | "dropped" | "expired" | "superseded" | "failed";
	at: number | null;
	until: number | null;
	updated: number | null;
	planned: boolean;
	params: Record<string, string> | null;
}

export interface NotifyUserEvent {
	at: string;
	t: number;
	name: "optin_check" | "optin_shown" | "optin_closed" | "optin_inferred" | "open" | "open_bad" | "played";
	pid: string;
	where: string | null;
	secs: number | null;
	err: string | null;
	can: "true" | "false" | null;
	state: string | null;
	nid: string | null;
	kind: string | null;
	why: string | null;
	age: number | null;
}

export interface NotifyUserView {
	userId: number;
	known: boolean;
	pids: string[];
	name: string | null;
	displayName: string | null;
	otherMatches?: number[];
	state: NotifyUserState | null;
	/** The kinds the player switched off in the game (`prefs`; the planner skips them as `pref_off`); null = never set. */
	prefs?: { off: string[]; rev: number; updated: number } | null;
	/** Newest first, at most 200. */
	sends: NotifyUserSend[];
	intents: NotifyUserIntent[];
	/** `opens` (plans/30): join rows that came from a send (props carry its nid), with their raw join data. */
	events: null | { from: string; to: string; more: boolean; rows: NotifyUserEvent[]; opens?: NotifyUserOpen[] };
	eventsError?: string;
}

export type NotifyUserLookup = { uid: string } | { pid: string } | { name: string };

/** GET /v1/notify/recent: the newest sends of everyone, newest first, with the cached name when known. */
export interface NotifyRecentSend extends NotifyUserSend {
	userId: number;
	name: string | null;
	displayName: string | null;
	/** The player's opt-in as the backend learned it (null = unknown); absent on older servers. */
	optin?: "subscribed" | "not_subscribed" | null;
}

/** GET /v1/notify/users: the opt-in list (learned from Roblox's answer to a send). Times unix ms. */
export type NotifyOptinState = "subscribed" | "not_subscribed" | "unknown" | "muted";
export interface NotifyOptinTotals {
	subscribed: number;
	notSubscribed: number;
	unknown: number;
	muted: number;
	newThisWeek: number;
}
export interface NotifyOptinUser {
	userId: number;
	name: string | null;
	displayName: string | null;
	optin: "subscribed" | "not_subscribed" | null;
	optinAt: number | null;
	/** check = Roblox's opt-in endpoint said so; inferred = a send's answer. */
	optinVia?: "check" | "inferred" | null;
	lastSeen: number | null;
	online: boolean;
	muteUntil: number | null;
	sends: number;
	opened: number;
}
export interface NotifyUsersView {
	counts: NotifyOptinTotals;
	users: NotifyOptinUser[];
	next: string | null;
}
export interface NotifyUsersParams {
	state?: NotifyOptinState;
	q?: string;
	limit?: number;
	cursor?: string;
}
export interface NotifyRecentView {
	sends: NotifyRecentSend[];
}

/** GET /v1/notify/config: the pushed `notifications` object, read-only here. */
export interface NotifyConfigView {
	config: Record<string, unknown> | null;
	updatedAt: number | null;
	by: string | null;
}

/** POST /v1/notify/test. */
export interface NotifyTestInput {
	userId: number;
	kind: string;
	params?: Record<string, string>;
	data?: string;
}

export interface NotifyTestResult {
	nid: string;
	status: string;
}

export interface MonetizationDay {
	date: string;
	/** Robux players paid. */
	robux: number;
	/** What the creator keeps: robux x creatorShare. */
	revenue: number;
	purchases: number;
	payers: number;
	activePlayers: number;
	arpdau: number;
}

export interface MonetizationProduct {
	kind: string;
	product: string | null;
	robux: number;
	revenue: number;
	purchases: number;
	payers: number;
	share: number;
}

export interface MonetizationResult {
	from: string;
	to: string;
	/** Share of the price the creator keeps (0.7: Roblox keeps 30%). */
	creatorShare: number;
	totals: {
		robux: number;
		revenue: number;
		purchases: number;
		payers: number;
		activePlayers: number;
		playerDays: number;
		payerConversion: number;
		arppu: number;
		arpdau: number;
		arpu: number;
		repeatPayers: number;
		repeatRate: number;
		purchasesPerPayer: number;
	};
	days: MonetizationDay[];
	products: MonetizationProduct[];
	firstPurchase: {
		newPlayers: number;
		payers: number;
		conversion: number;
		medianMinutes: number | null;
		avgMinutes: number | null;
		bySession: { session: string; payers: number; share: number }[];
	};
}

/** One buyer (the `monetization-players` query): what they bought, of one product or of everything. */
export interface MonetizationPlayer {
	pid: string;
	purchases: number;
	robux: number;
	revenue: number;
	/** Distinct products bought. */
	products: number;
	firstAt: string;
	lastAt: string;
	uid?: number;
	name?: string;
	displayName?: string;
}

/** The `monetization-players` query: the buyers of one product (or of anything), biggest spenders first; at most 200. */
export interface MonetizationPlayers {
	kind: string | null;
	product: string | null;
	creatorShare: number;
	total: number;
	more: number;
	players: MonetizationPlayer[];
}

/** One purchase (the `monetization-purchases` query): who bought what, when, for how much and where. */
export interface MonetizationPurchase {
	pid: string;
	sid: string;
	at: string;
	kind: string;
	product: string | null;
	robux: number;
	revenue: number;
	/** The `where` prop (e.g. `shop`). */
	where: string | null;
	uid?: number;
	name?: string;
	displayName?: string;
}

/** The `monetization-purchases` query: the latest purchases, newest first; at most 200. */
export interface MonetizationPurchases {
	creatorShare: number;
	total: number;
	more: number;
	purchases: MonetizationPurchase[];
}

/** Every named query and its result. */
export interface QueryResults {
	overview: OverviewResult;
	roblox: RobloxResult;
	retention: RetentionResult;
	ltv: LtvResult;
	churn: ChurnResult;
	demographics: DemographicsResult;
	explain: ExplainResult;
	funnel: FunnelResult;
	"funnel-progress": FunnelProgressResult;
	"playtime-funnel": PlaytimeFunnelResult;
	"funnel-players": FunnelPlayers;
	timeline: TimelineResult;
	"player-graph": GraphData;
	"player-stats": PlayerStatsResult;
	flow: GraphData;
	experiment: ExperimentResult;
	"experiment-players": ExperimentPlayers;
	confusion: ConfusionResult;
	"recording-layers": RecordingLayersResult;
	"recording-sessions": RecordingSessionsResult;
	"recording-replay": RecordingReplayResult;
	"quit-autopsy": QuitAutopsyResult;
	"first-action": FirstActionResult;
	"top-events": TopEventsResult;
	servers: unknown;
	deployReport: unknown;
	players: PlayersResult;
	values: ValuesResult;
	events: EventsResult;
	benchmarks: BenchmarksResult;
	realtime: RealtimeResult;
	trends: TrendsResult;
	"session-time": SessionTimeResult;
	"first-play-bounce": FirstPlayBounceResult;
	"perf-client": PerfSeriesResult;
	"perf-server": PerfSeriesResult;
	"perf-compare": PerfCompareResult;
	economy: EconomyResult;
	monetization: MonetizationResult;
	"monetization-players": MonetizationPlayers;
	"monetization-purchases": MonetizationPurchases;
	"notify-funnel": NotifyFunnelResult;
	"notify-optin": NotifyOptinResult;
	"notify-queue": NotifyQueueResult;
	"feedback-summary": FeedbackSummaryResult;
	"feedback-list": FeedbackListResult;
	"map-positions": MapPositionsResult;
}

// Player feedback (plans/32) ------------------------------------------------------------------------------------------------

/** One scale's distribution (`legacy_faces5`: the older custom/feedback rows, mapped). */
export interface FeedbackScaleSummary {
	scale: string;
	/** thumbs | stars | scale (anything else renders as a scale). */
	type: string;
	steps: number;
	legacy: boolean;
	n: number;
	rated: number;
	textOnly: number;
	/** Every step of the scale (thumbs 0 / 1, else 1..steps) with its label when known. */
	counts: { r: number; label: string | null; n: number }[];
	labels: Record<string, string>;
	avgR: number | null;
	avgNorm: number | null;
	firstAt: string | null;
	lastAt: string | null;
}

export interface FeedbackTrendPoint {
	at: string;
	t: number;
	n: number;
	rated: number;
	withText: number;
	avgNorm: number | null;
}

export interface FeedbackSummaryResult {
	from: string;
	to: string;
	total: number;
	withText: number;
	players: number;
	rated: number;
	legacy: number;
	avgNorm: number | null;
	scales: FeedbackScaleSummary[];
	thumbs: { up: number; down: number; upShare: number } | null;
	bucket: "hour" | "day";
	trend: FeedbackTrendPoint[];
}

export interface FeedbackRow {
	t: number;
	at: string;
	pid: string;
	sid: string;
	dev: string | null;
	state: string | null;
	scale: string;
	type: string;
	steps: number;
	r: number | null;
	norm: number | null;
	label: string | null;
	text: string | null;
	len: number;
	topic: string | null;
	ctx: Record<string, string | number | boolean> | null;
	play_s: number | null;
	legacy: boolean;
	uid?: number;
	name?: string;
	displayName?: string;
}

export interface FeedbackListResult {
	total: number;
	offset: number;
	more: boolean;
	rows: FeedbackRow[];
}

export type QueryName = keyof QueryResults;

export interface QueryInfo {
	name: string;
	summary: string;
	defaultDays: number;
}

// Fleet (analytics/src/fleet) -------------------------------------------------------------------------------------------

export interface FleetServer {
	job: string;
	serverType: string | null;
	branch: string | null;
	channel?: string | null;
	artifact: string | null;
	players: number | null;
	maxPlayers: number | null;
	startedAt: string | null;
	lastWrite?: string | null;
	lastSeen?: string | null;
	ageSeconds?: number;
	appliedSeq: number | null;
	generation: number | null;
	health: string | null;
	lastError: string | null;
	kernel: string | null;
	experiment: boolean | null;
	placeId?: number | null;
	/** The place version the server runs (heartbeat `pv`); null or missing from older kernels. */
	placeVersion?: number | null;
	serverVersion?: number | null;
	/** Kernel 0.4.0: the heartbeat's budget summary `bu` (requests per minute next to Roblox's limits; fleet API only). */
	budget?: ServerBudget | null;
	/**
	 * Kernel 0.4.2 (fleet API only; null or missing when unknown, e.g. an older kernel or backend): server TPS averaged
	 * since the previous heartbeat and its slowest second, physics FPS, total memory and the Lua heap in MB.
	 */
	tps?: number | null;
	tpsMin?: number | null;
	physFps?: number | null;
	memMb?: number | null;
	luaMb?: number | null;
	/** Why the server needs a look (backend fleet/health.ts); empty or missing when nothing tripped. */
	reasons?: HealthReason[];
	/**
	 * The public address its heartbeats come from (latest and first), and when it last changed. Owners (the admin role)
	 * only: missing for the read-only web role.
	 */
	ip?: string | null;
	firstIp?: string | null;
	ipChangedAt?: string | null;
	/**
	 * Where the server is: from its Roblox region when it sent one (geoSource "roblox"), else the latest address in the
	 * backend's offline IP database (geoSource "ip"); null or missing while unknown.
	 */
	location?: ServerLocation | null;
	/** game.ServerRegion: the hosting data center's IATA airport code ("IAD"); null or missing from older kernels and backends. */
	region?: string | null;
	/** Where `location` came from; missing from older backends (then it is the IP estimate). */
	geoSource?: "roblox" | "ip" | null;
	/** Plans/34: the game's custom column values from its latest heartbeat (GET /v1/fleet/columns names them); null or missing: none. */
	cv?: Record<string, GameColumnValue> | null;
	/** Plans/37 v2: the rules the kernel enforces (heartbeat `rules`); null or missing from older kernels (prod). */
	rules?: "dev" | "prod" | null;
	/** Plans/37 v2: remote exec runs on this server (heartbeat `xr`); over 0 = "exec'd" (untrusted until it closes). */
	execRuns?: number;
}

// Plans/34: game-defined debug (backend src/fleet/live-debug.ts) ---------------------------------------------------------

export type GameColumnValue = string | number | boolean | null;

/** A column the game declared (GET /v1/fleet/columns): name, label, display type. */
export interface GameColumn {
	n: string;
	l?: string;
	t?: "string" | "number" | "bool";
}

/** A read-only command the game declared (op `game.<n>`). */
export interface GameCommand {
	n: string;
	l?: string;
	d?: string;
}

/** A stream the game declared (key `game.<n>` in a frame). */
export interface GameStream {
	n: string;
	hz: number;
	k: "points" | "json";
	l?: string;
}

/** The built-in `positions` stream's player. x / y / z absent with st "none" (no character). */
export interface LivePlayer {
	u: number;
	n: string;
	x?: number;
	y?: number;
	z?: number;
	yaw?: number;
	hp?: number;
	st: "alive" | "dead" | "none";
}

/** A `points` stream's point. */
export interface StreamPoint {
	x: number;
	y: number;
	z: number;
	label?: string;
	color?: string;
}

/** One sample: the kernel's time (unix ms) and each stream's value (`positions`, `game.<name>`). */
export interface StreamFrame {
	t: number;
	s: { positions?: { players: LivePlayer[] } } & Record<string, unknown>;
}

/** GET /v1/fleet/servers/<job>/streams. */
export interface ServerStreams {
	declared: { streams: GameStream[]; commands: GameCommand[] };
	frames: StreamFrame[];
}

/** GET /v1/fleet/live-map: each live server's latest positions. */
export interface LiveMapServer {
	job: string;
	branch: string | null;
	artifact: string | null;
	at: number;
	players: LivePlayer[];
}

/** A server's location, city level at best. */
export interface ServerLocation {
	/** ISO 3166-1 alpha-2. */
	country: string | null;
	countryName: string | null;
	region: string | null;
	city: string | null;
	lat: number | null;
	lon: number | null;
	asn: number | null;
	org: string | null;
}

/** Whether locations can be shown and the database to credit (DB-IP Lite: CC BY 4.0, shown next to locations). */
export interface GeoStatus {
	state: "ready" | "missing" | "off";
	source: string | null;
	attribution: string | null;
	attributionUrl: string | null;
	built: string | null;
}

/** One signal behind a server's health: its reading and the line it crossed. */
export interface HealthReason {
	signal: "health" | "tps" | "memory" | "heartbeat";
	label: string;
	value: number | string;
	threshold: number | string;
	unit: string | null;
	op: "<" | ">" | "!=";
}

/** Kernel 0.4.0 `bu`: ds DataStore (r read, w write, lr/lw limits, br/bw budget left), ms MemoryStore units, h HTTP, mg MessagingService, by per caller, mem MB. */
export interface ServerBudget {
	p?: number;
	ds?: { r?: number; w?: number; l?: number; x?: number; lr?: number; lw?: number; br?: number; bw?: number };
	ms?: { u?: number; l?: number };
	h?: { r?: number; l?: number };
	mg?: { p?: number; lp?: number; s?: number; ls?: number };
	by?: Partial<Record<"k" | "d" | "a" | "g" | "f", number>>;
	mem?: { t?: number; h?: number };
}

/**
 * Plans/25: what the server page knows about one JobId (any age). "gone": the servers row is gone (kept 30 days) but
 * alerts, deploy reports, debug bundles or metrics still name the JobId.
 */
export type ServerState = "live" | "closed" | "lost" | "gone" | "unknown";

/** Plans/25: the remote debug session of one server, as the backend sees it. */
export interface DebugStatus {
	watched: boolean;
	watchedUntil?: number;
	/** The server polled in the last 15 s. */
	connected: boolean;
	lastPollAt?: number;
}

/** POST /v1/fleet/servers/<job>/watch. */
export interface WatchReply extends DebugStatus {
	job: string;
	/**
	 * Plans/25 "Instant wake": a wake message went out to this server lately (the backend has an Open Cloud messaging key),
	 * so it should poll within seconds. Absent (backends before it) or false: it polls at its next heartbeat.
	 */
	wake?: boolean;
}

/**
 * GET /v1/fleet/servers/<job>: its servers row of any age (rows go 30 days after a server is gone), its state, the debug
 * session and its history (missing from backends before debug bundles).
 */
export interface FleetServerDetail {
	server: (FleetServer & { closedAt?: string | null; lostAt?: string | null; firstSeen?: string }) | null;
	state: ServerState;
	debug: DebugStatus;
	history?: ServerHistory;
	/** Older backends: missing. */
	geo?: GeoStatus;
}

/** What the fleet still holds about a JobId, newest first. */
export interface ServerHistory {
	alerts: FleetAlert[];
	reports: FleetServerReport[];
	bundles: BundleSummary[];
	/** Generation starts from its bundles' deploy history. */
	swaps: BundleSwap[];
	/** The time range its metrics cover (raw points and 5-minute rollups), unix ms. */
	metrics: { from: number | null; to: number | null };
}

/** One deploy report of one server. */
export interface FleetServerReport {
	seq: number;
	branch: string | null;
	artifact: string | null;
	job: string;
	result: string;
	error: string | null;
	seconds: number | null;
	at: number;
	generation?: number | null;
	kernel?: string | null;
	players?: number | null;
}

/** Kernel 0.5.3: a debug bundle's summary (GET /v1/fleet/servers/<job>/bundles). */
export interface BundleSummary {
	id: string;
	job: string;
	/** What made the kernel send it: an alert code, start_failed, health_rollback, players_moved, closing, manual. */
	code: string;
	level: "critical" | "warning" | "info";
	message: string;
	closing: boolean;
	at: number;
	time: string;
	kernel: string | null;
	branch: string | null;
	artifact: string | null;
	seq: number | null;
	generation: number | null;
	players: number;
	size: number;
	stage?: string | null;
	error?: string | null;
}

export interface BundleSwap {
	at: number;
	name: string | null;
	artifact: string | null;
	branch: string | null;
	reason: string | null;
	loadSeconds: number | null;
	swapSeconds: number | null;
	bundle: string;
}

/**
 * GET /v1/fleet/bundles/<id>: the summary and the posted JSON. Every section is the kernel's, untrusted: the page shows
 * it as text only. `playerLogs` is missing for the read-only role (`playerLogsHidden`).
 */
export interface DebugBundle extends BundleSummary {
	body: BundleBody;
	playerLogsHidden?: boolean;
}

export interface BundleBody {
	/** `triggers`: every trigger that joined this bundle (those within 3 s of the first). */
	failure?: { stage?: unknown; error?: unknown; report?: unknown; triggers?: unknown } | null;
	server?: Record<string, unknown> | null;
	deploy?: Record<string, unknown> | null;
	fallback?: Record<string, unknown> | null;
	alerts?: unknown[] | null;
	players?: unknown[] | null;
	serverLog?: unknown[] | null;
	playerLogs?: Record<string, unknown> | null;
	[key: string]: unknown;
}

/** GET /v1/fleet/servers?gone=1: a closed or lost server. */
export type GoneServer = FleetServer & { closedAt: string | null; lostAt: string | null; state: "closed" | "lost"; firstSeen?: string };

/** GET /v1/fleet/debug/audit: one queued command (never its answer, never a player's UserId). */
export interface DebugAuditEntry {
	at: number;
	/** "roblox:<UserId>" (an owner) or "token". */
	who: string;
	ip: string;
	op: string;
	job: string;
	/** Sizes and plain numbers only (an exec: its label, h=<8 hex>, size, timeout, and on its outcome line "-> <outcome> in <ms> ms"). */
	args: string;
	id: string;
	/** Plans/37 exec lines: the server's branch when known. */
	branch?: string;
	/** Plans/37 exec lines: the hash, label, bytecode size, timeout and signed rules (never the code). */
	exec?: { h: string; label?: string; bytes: number; timeout: number; rules?: string };
	/** Plans/37: set on an exec's outcome line ("ok", "error", a refusal code, "failed", "expired"). */
	outcome?: string;
	ms?: number;
}

/** The read-only remote debug ops (v1). */
export type RemoteOp = "status" | "builds" | "budget" | "logs" | "players" | "player.logs" | "errors" | "modules" | "state" | "assets" | "network" | "dex.children" | "dex.props" | `game.${string}`;

/** A queued command and, once answered, its result (kept 3 minutes on the backend, in memory only). */
export interface RemoteCommand {
	id: string;
	op: string;
	state: "queued" | "sent" | "done" | "failed" | "expired";
	createdAt: number;
	expiresAt: number;
	sentAt?: number;
	doneAt?: number;
	ms?: number;
	result?: unknown;
	error?: string;
	/** Secrets the kernel replaced with <redacted> in the answer. */
	redacted?: number;
}

// Remote debug answers (plans/25). The shapes the kernel (RemoteDebug.luau, Kernel.server.luau ops) and the framework
// (src/devtools/remote-debug.ts, the dev menu's readers) send; copied, not imported. Every field is optional where an
// older kernel or framework may leave it out: the page shows what is there.

/** A log line: `t` = unix seconds. Server ring (op logs) and a client's ring (op player.logs). */
export interface RemoteLogEntry {
	i: number;
	t: number;
	kind: "output" | "info" | "warning" | "error";
	text: string;
}

/** op logs: the newest `limit` entries after `since`, oldest first; `last` = the newest index (for "Fetch newer"). */
export interface RemoteLogs {
	entries: RemoteLogEntry[];
	last: number;
}

/** op player.logs. */
export interface RemotePlayerLogs {
	userId: number;
	name: string;
	entries: RemoteLogEntry[];
}

/** op players: one player in the server. */
export interface RemotePlayer {
	userId: number;
	name: string;
	displayName?: string;
	/** Dev by the kernel's access rule (and why, and the role). */
	dev?: boolean;
	reason?: string;
	role?: string;
	accountAge?: number;
	pingMs?: number;
	/** How this client's generation start went (the kernel's client report). */
	client?: { generation?: string; ok?: boolean; error?: string; at?: number; [key: string]: unknown };
}

export interface RemotePlayers {
	players: RemotePlayer[];
	max?: number;
}

/** op status: the kernel's status() (Server > Status) and the heartbeat's fleet status. Read loosely. */
export interface RemoteStatus {
	status?: {
		jobId?: string;
		placeId?: number;
		placeVersion?: number;
		serverType?: string;
		branch?: string;
		channel?: string;
		rules?: string;
		pinned?: boolean;
		uptime?: number;
		generation?: { name?: string; number?: number; uptime?: number; artifact?: { id?: string; [key: string]: unknown } };
		players?: number;
		maxPlayers?: number;
		kernelVersion?: string;
		kernelBuild?: string;
		memoryMb?: number;
		luaHeapKb?: number;
		appliedSeq?: number;
		signedOnly?: boolean;
		health?: { state?: string; [key: string]: unknown };
		remoteDebug?: { state?: string; polls?: number; commands?: number; answered?: number; refused?: number; redacted?: number; lastError?: string };
		[key: string]: unknown;
	};
	fleet?: Record<string, unknown>;
}

/** op builds: Server > Branch. Branch heads, the known builds (one DataStore read) and this server's last deploy reports. */
export interface RemoteBuilds {
	branches?: { name: string; channel?: string; artifactId?: string; assetId?: number; commit?: string; seq?: number; deployedAt?: number; by?: unknown }[];
	artifacts?: {
		branch?: string;
		artifactId?: string;
		assetId?: number;
		seq?: number;
		commit?: string;
		/** Unix seconds (the kernel's deployment entries call it `at`). */
		at?: number;
		channel?: string;
		live?: boolean;
		running?: boolean;
		verified?: unknown;
	}[];
	artifactsError?: string;
	/** The fleet report format: s seq, b branch, a artifact, r result, e error, d seconds, t unix s, g generation, k kernel. */
	reports?: { s?: number; b?: string; a?: string; r?: string; e?: string; d?: number; t?: number; g?: number; k?: string }[];
}

/** op budget: Server > Budget (kernel 0.4.0 api:budget()). */
export interface RemoteBudget {
	missing?: boolean;
	players?: number;
	window?: number;
	kinds?: Record<string, { rows?: { name: string; used: number; limit: number; left?: number }[]; callers?: Record<string, number> }>;
	detail?: { caller: string; kind: string; op: string; perMinute: number; total: number }[];
	memory?: { total?: number; luaHeap?: number; heapKb?: number; tags?: { name: string; mb: number }[] };
	generations?: { name: string; modules: number; running: boolean }[];
	refused?: number;
}

/** op errors: the error reports' counters and the busiest templates (never a raw message). */
export interface RemoteErrors {
	enabled?: boolean;
	missing?: boolean;
	kinds?: number;
	waiting?: number;
	seen?: { server: number; client: number };
	sent?: number;
	requests?: number;
	failed?: number;
	rejected?: number;
	dropped?: Record<string, number>;
	lastError?: string;
	lastOkAt?: number;
	top?: { fp: string; template: string; total: number; realm: "server" | "client" }[];
}

/** op modules: the running modules and the persist store summary (Modules tab). */
export interface RemoteModules {
	modules?: { name: string; dependencies?: string[]; loadOrder?: number; initMs?: number }[];
	state?: {
		modules?: { name: string; dependencies?: string[]; loadOrder?: number; initMs?: number; hooks?: string[] }[];
		persist?: { key: string; kind: string; entries: number; preview: string }[];
	};
}

/** One query of op state (Modules > State). root "" = the list of roots; path = segments below the root. */
export interface StateQuery {
	root: string;
	path: string[];
	page?: number;
	filter?: string;
	keep?: string[];
}

export interface StateEntry {
	key: string;
	/** The path segment that opens it (for a root: its token). */
	seg: string;
	type: string;
	preview: string;
	expandable: boolean;
	cycle?: boolean;
}

/** One answer of op state (one per query, in order). */
export interface StateReply {
	type: string;
	preview: string;
	size: number;
	capped?: boolean;
	truncated?: boolean;
	matched: number;
	entries: StateEntry[];
	page: number;
	pages: number;
	hasMore: boolean;
	missing?: boolean;
	tooDeep?: boolean;
}

/** op assets: the last hot-asset sync (Modules > Assets). */
export interface RemoteAssets {
	manifest?: "none" | "ok" | "invalid" | "unread";
	from?: string;
	errors?: string[];
	running?: boolean;
	ms?: number;
	timedOut?: boolean;
	entries?: { key: string; id: number; wanted?: number; n?: number; version?: number; live: boolean; source?: string; error?: string; ms?: number }[];
	unmanaged?: string[];
}

/** op network: per-remote counters. */
export interface RemoteNetwork {
	remotes: { path: string; inbound: number; outbound: number; rejected: number; errors: number }[];
	supported: boolean;
}

/** op dex.children: one page per node asked. `parent` 0 = game. */
export interface DexRow {
	id: number;
	name: string;
	className: string;
	childCount: number;
	parent: number;
}

export interface DexChildrenPage {
	id: number;
	rows: DexRow[];
	total: number;
	offset: number;
	/** The id is no longer valid (destroyed, or the server forgot it). */
	gone?: boolean;
}

/** op dex.props: one instance's properties, attributes and tags (read-only). */
export interface DexPropRow {
	name: string;
	category: string;
	kind: string;
	text: string;
	readOnly?: boolean;
	deprecated?: boolean;
	enumType?: string;
	/** Instance values: the referenced instance's id. */
	ref?: number;
}

export interface DexProps {
	id: number;
	name: string;
	className: string;
	path: string;
	props: DexPropRow[];
	attrs: DexPropRow[];
	tags: string[];
}

export interface FleetServers {
	servers: FleetServer[];
	players: number;
	byArtifact: { artifact: string; servers: number; players: number }[];
	byHealth: Record<string, number>;
	/** Older backends: missing. */
	geo?: GeoStatus;
}

export interface FleetAlert {
	id: number;
	at: number;
	level: "critical" | "warning" | "info";
	code: string;
	message: string;
	branch?: string | null;
	artifact?: string | null;
	job?: string | null;
	seq?: number | null;
	acked: boolean;
	source?: "game" | "cli" | "server";
	createdAt?: string;
	details?: Record<string, unknown> | null;
}

export interface FleetReportResult {
	result: string;
	servers: number;
	players: number;
	medianSeconds: number | null;
	maxSeconds: number | null;
}

export interface FleetReports {
	seq: number | null;
	branch: string | null;
	artifact: string | null;
	startedAt: string | null;
	firstReport?: string | null;
	lastReport?: string | null;
	reported: number;
	results: FleetReportResult[];
	errors: { error: string; servers: number; exampleJob: string }[];
	behind: FleetServer[];
	stuck: string[];
	reports?: { seq: number; job: string; result: string; error: string | null; seconds: number | null; at: number; kernel?: string | null }[];
}

export interface Health {
	ok: boolean;
	runtime?: string;
	uptimeSeconds?: number;
	rssMb?: number;
	analytics?: { loaderLagSeconds: number; live: { events: number; recordings: number }; loadedRows: number };
	fleet?: { servers: number; alerts: number; unacked: number; streams: number };
}

/** pid <-> UserId on the analytics server (identity rows). */
export interface Identity {
	pid: string;
	uid: number;
	firstSeen: string;
	lastSeen: string;
}

export interface BackfillResult {
	scanned: number;
	added: number;
	known: number;
	nextPageToken?: string;
}

export interface SqlResult {
	columns: { name: string; type: string }[];
	rows: unknown[][];
	truncated: boolean;
	ms: number;
}

export interface StoragePart {
	key: string;
	label: string;
	bytes: number;
	files: number;
	oldest?: string;
	newest?: string;
	days?: number;
}

export interface StorageReport {
	at: string;
	cacheSeconds: number;
	totalBytes: number;
	parts: StoragePart[];
	rows: { liveEvents: number; liveRecordings: number; parquetEvents: number; parquetRecordings: number } | null;
	growth: { todayBytes: number; avgPerDayBytes: number | null; days: { date: string; bytes: number }[] } | null;
	disk: DiskStatus | null;
}

/** The disk the data folder is on (GET /v1/storage, GET /v1/admin/backups): free space and the warning level. */
export interface DiskStatus {
	freeBytes: number;
	totalBytes: number;
	/** Free space as a percent of the disk. */
	freePercent: number;
	/** warning under warnFreePercent free, critical under criticalFreePercent (0 = that level is off). */
	level: "ok" | "warning" | "critical";
	warnFreePercent: number;
	criticalFreePercent: number;
	at: string;
}

// Sign-in (GET /v1/auth/check) -----------------------------------------------------------------------------------------

/**
 * Who is signed in: a Roblox user or an API key (plans/38). The env admin token is saved as the API key "admin (from env)",
 * so signing in with it gives a key user too.
 */
export type AuthUser = { kind: "roblox"; userId: number; name: string; displayName?: string; avatar?: string; login?: "typetorch.dev" } | { kind: "key"; id: string; name: string };

/** "admin" holds every permission; "web" reads (and maybe more, see permissions); "game" is the fleet key (no explorer). */
export type AuthRole = "admin" | "web" | "game" | "lookup";

/** A permission (backend src/server/permissions.ts): `area:action`. */
export type Permission =
	| "ingest:write"
	| "identity:resolve"
	| "players:read"
	| "players:ban"
	| "explorer:read"
	| "analytics:sql"
	| "sensitive:read"
	| "settings:write"
	| "experiments:write"
	| "notify:manage"
	| "maps:manage"
	| "queries:write"
	| "fleet:debug"
	| "fleet:exec"
	| "data:manage"
	| "access:manage";

export interface AuthInfo {
	ok: true;
	role: AuthRole;
	/** What this caller may do (plans/38). Absent from an older backend: the role decides then. */
	permissions?: Permission[];
	/** The caller's roles (plans/38). */
	roles?: string[];
	/** "cookie" = an explorer session; "bearer" = a token in the request (the dev proxy adds one). */
	via: "bearer" | "cookie";
	user?: AuthUser;
	version?: string;
	/** The TypeTorch Dashboard (the typetorch.dev broker's origin), while Sign in with typetorch.dev is on. */
	dashboard?: string;
}

/** Which logins the backend offers (the body of a 401 from the auth check). */
export interface LoginOptions {
	/** API key login (runtime setting `tokenLogin`, env TYPETORCH_TOKEN_LOGIN). */
	token: boolean;
	roblox: boolean;
	/** Sign in with typetorch.dev (on unless the backend sets TYPETORCH_CENTRAL_LOGIN=off). */
	typetorch?: boolean;
	/** The TypeTorch Dashboard (the typetorch.dev broker's origin), while Sign in with typetorch.dev is on. */
	dashboard?: string;
}

/** A mobile app token (GET /v1/auth/mobile/tokens): who, which role, which device; never the token itself. */
export interface MobileTokenView {
	id: string;
	device: string;
	user: { kind: "key"; id: string; name: string } | { kind: "roblox"; userId: number; name: string; login?: "typetorch.dev" };
	role: "admin" | "web";
	createdAt: string;
	expiresAt: string;
	lastUsedAt: string | null;
	revokedAt?: string;
	revokeReason?: string;
	current?: true;
}

export interface MobileTokenList {
	tokens: MobileTokenView[];
	/** TYPETORCH_MOBILE_TOKEN_DAYS. */
	lifetimeDays: number;
}

/** The Settings page's read-only line about Sign in with typetorch.dev (set in the environment only). */
export interface CentralLoginInfo {
	on: boolean;
	issuer?: string;
	fingerprint?: string;
}

// Error logs (GET /v1/errors) ------------------------------------------------------------------------------------------

export interface ErrorWindow {
	from: string;
	to: string;
	bucketSeconds: number;
	buckets: number;
}

export interface ErrorKind {
	fp: string;
	template: string;
	/** First line of the sample stack. */
	topFrame: string | null;
	realm: "server" | "client" | string;
	count: number;
	players: number;
	firstAt: string;
	lastAt: string;
	total: number;
	/** Counts per bucket across the window, oldest first. */
	spark: number[];
}

export interface ErrorList {
	window: ErrorWindow;
	kinds: ErrorKind[];
	totals: { count: number; kinds: number; players: number };
	more: number;
	/** Builds (artifact ids) with errors in the window under the other filters, most recently seen first. */
	builds?: { build: string; n: number; lastAt: string }[];
}

/** GET /v1/errors/<fp>/players: who hit one kind in the window (at most 200), most occurrences first. */
export interface ErrorPlayer {
	pid: string;
	/** The UserId and Roblox names when the server knows them. */
	uid?: number;
	name?: string;
	displayName?: string;
	/** Occurrences in the reports (one minute of one server) that named the player: an upper bound when several players share a minute. */
	count: number;
	/** UTC days they hit it in the window. */
	days: number;
	firstAt: string;
	lastAt: string;
	realms: string[];
}

export interface ErrorPlayers {
	fp: string;
	window: { from: string; to: string };
	players: ErrorPlayer[];
	total: number;
	more: number;
	/** Occurrences in reports that named no player, per side. */
	withoutPlayer: { realm: string; count: number; firstAt: string; lastAt: string }[];
}

/** One error kind a player hit (GET /v1/players/<pid>/errors). */
export interface PlayerErrorKind {
	fp: string;
	template: string;
	topFrame: string | null;
	/** "server" and/or "client": where the reports naming the player came from. */
	realms: string[];
	/** Occurrences in the reports (one minute of one server) that named the player: an upper bound when several players share a minute. */
	count: number;
	days: number;
	firstAt: string;
	lastAt: string;
	/** All-time occurrences of the kind, every player. */
	total: number;
}

export interface PlayerErrors {
	pid: string;
	window: { from: string; to: string };
	errors: PlayerErrorKind[];
	total: number;
	more: number;
}

export interface ErrorDetail {
	kind: { fp: string; template: string; stack: string | null; realm: string; firstAt: string; lastAt: string; total: number };
	window: ErrorWindow;
	count: number;
	players: number;
	series: { t: string; n: number }[];
	byBuild: { build: string; n: number }[];
	byBranch: { branch: string; n: number }[];
	byRealm: { realm: string; n: number }[];
	/** The game servers that reported it (newer backends), most occurrences first, at most 20. */
	byJob?: { job: string; n: number; branch: string; build: string; lastAt: string }[];
}

/** GET /v1/servers/<job>/errors: the error kinds one game server reported. */
export interface ServerErrors {
	job: string;
	window: { from: string; to: string };
	errors: { fp: string; template: string; topFrame: string | null; realms: string[]; count: number; firstAt: string; lastAt: string; total: number }[];
	total: number;
	more: number;
}

// Saved queries (GET /v1/saved-queries) --------------------------------------------------------------------------------

export const SAVED_QUERY_CHARTS = ["table", "bar", "line"] as const;
export type SavedQueryChart = (typeof SAVED_QUERY_CHARTS)[number];

export interface SavedQuery {
	id: number;
	name: string;
	sql: string;
	chart: SavedQueryChart | null;
	pinned: boolean;
	createdBy: string;
	createdAt: string;
	updatedBy: string;
	updatedAt: string;
}

export interface SavedQueryInput {
	name?: string;
	sql?: string;
	chart?: SavedQueryChart | null;
	pinned?: boolean;
}

// Runtime settings (GET / PATCH /v1/admin/settings) --------------------------------------------------------------------

/** "dashboard" = saved on the Settings page; "env" = the environment; "default" = neither (the built-in default). */
export type SettingSource = "env" | "dashboard" | "default";
export type SettingKind = "secret" | "choice" | "levels" | "ips" | "switch" | "number" | "alertRules" | "kindSwitches" | "names" | "dropRules";

/** One error drop rule (backend src/errors/drop-rules.ts). */
export interface ErrorDropRule {
	id: string;
	expr: string;
	note?: string;
	on: boolean;
}

/** GET /v1/errors/drop-rules. */
export interface ErrorDropRules {
	rules: (ErrorDropRule & { error?: string })[];
	counts: Record<string, { items: number; occurrences: number; lastAt: number | null }>;
	since: string;
	source: "env" | "dashboard" | "default";
}

/** POST /v1/errors/drop-rules/preview. */
export type DropPreview =
	| { ok: false; error: string }
	| { ok: true; days: number; kinds: number; matchedKinds: number; matchedOccurrences: number; allOccurrences: number; matches: { fp: string; template: string; realm: string; lastAt: string; occurrences: number }[] };

/** One threshold of a backend alert rule (or a general value: repeatMinutes, perHour). */
export interface AlertParamDef {
	key: string;
	env: string;
	label: string;
	unit: string;
	min: number;
	max: number;
	default: number;
	zero?: string;
}

export type AlertLevelName = "critical" | "warning" | "info";

export interface AlertRuleDef {
	id: string;
	code: string;
	env: string;
	group: "errors" | "players" | "ingest" | "backend" | "disk";
	label: string;
	help: string;
	level: AlertLevelName;
	on: boolean;
	needs: ("analytics" | "fleet")[];
	params: AlertParamDef[];
}

/** The backend alert rules' definitions (on the backendAlerts setting). */
export interface AlertRulesMeta {
	general: AlertParamDef[];
	rules: AlertRuleDef[];
}

/** The backendAlerts setting's value. */
export interface BackendAlertSettings {
	on: boolean;
	repeatMinutes: number;
	perHour: number;
	rules: Record<string, { on: boolean; level: AlertLevelName; params: Record<string, number> }>;
}

/** GET /v1/admin/alert-rules: what each rule saw on the last run. */
export interface AlertRulesStatus {
	on: boolean;
	tickSeconds: number;
	lastRunAt: string | null;
	lastRunMs: number | null;
	raised: number;
	deduped: number;
	throttled: number;
	failed: number;
	rules: { id: string; state: "off" | "unavailable" | "waiting" | "ok" | "firing"; note: string; lastRaisedAt: string | null }[];
}

interface SettingBase {
	key: string;
	/** The environment variable that gives the default. */
	env: string;
	group: "alerts" | "backendAlerts" | "access" | "limits" | "retention" | "notify" | "keys";
	label: string;
	help: string;
	kind: SettingKind;
	source: SettingSource;
	options?: string[];
	min?: number;
	max?: number;
	/** What 0 means, when 0 is allowed outside min..max ("forever"). */
	zero?: string;
	unit?: string;
	maxEntries?: number;
	/** alertRules: the rule definitions. */
	rules?: AlertRulesMeta;
}

/** A secret (the alert webhook): only whether it is set, never the value. */
export interface SecretSetting extends SettingBase {
	kind: "secret";
	set: boolean;
	/** Whether the environment has one (what "Reset to env" brings back). */
	fallbackSet: boolean;
}

export interface ValueSetting extends SettingBase {
	kind: Exclude<SettingKind, "secret">;
	value: unknown;
	/** The environment's value (or the default): what "Reset to env" brings back. */
	fallback: unknown;
	fallbackSource: "env" | "default";
}

export type RuntimeSetting = SecretSetting | ValueSetting;

export interface SettingsAuditEntry {
	at: string;
	who: string;
	via: "bearer" | "session";
	action: "change" | "test-alert";
	set?: string[];
	reset?: string[];
	result?: string;
}

export interface SettingsView {
	/** False when TYPETORCH_RUNTIME_SETTINGS=off: the environment applies and changes are refused. */
	enabled: boolean;
	settings: RuntimeSetting[];
	/** Environment variables that can't change here (change them on Coolify and redeploy). */
	envOnly: string[];
	audit: SettingsAuditEntry[];
	/** The caller's address as the server sees it, and whether this is a Roblox session. */
	you: { ip: string; roblox: boolean };
	robloxSignIn: boolean;
	/** Sign in with typetorch.dev (missing on backends before it). */
	centralLogin?: CentralLoginInfo;
	/** On a save: the keys that changed, and browser sessions made with an API key that ended (API key login turned off). */
	changed?: string[];
	sessionsEnded?: number;
}

/** PATCH /v1/admin/settings: the full view, or only what changed for a caller without sensitive:read. */
export type SettingsSaved = SettingsView | { settings?: undefined; changed: string[]; sessionsEnded?: number };

export interface TestAlertResult {
	ok: boolean;
	status?: number;
	error?: string;
}

/** One entry of Roblox's game server logs (GET /v1/roblox/servers/<job>/logs; Open Cloud, beta, read loosely). */
export interface RobloxServerLog {
	time: string | null;
	/** As Roblox spells it (an error or a warning). */
	severity: string | null;
	message: string | null;
	/** Identical messages Roblox folded into this entry, when it says. */
	count: number | null;
	stack: string | null;
	placeVersion: number | null;
	/** Roblox's other plain fields. */
	fields: Record<string, string | number | boolean>;
}

export interface RobloxServerLogs {
	jobId: string;
	placeId: number;
	placeVersion: number;
	logs: RobloxServerLog[];
	nextPageToken: string | null;
	cached: boolean;
}

/** Roblox Observability (the backend's Roblox server and session sync, with the Open Cloud key). */
export interface RobloxObservabilityState {
	configured: boolean;
	/** The last sync's problem (e.g. the key lacks universe:read), or null. */
	error: string | null;
	lastSyncAt: string | null;
	servers: number;
	sessions: number;
	matched: number;
}

/** One Roblox play session the sync stored (Roblox doesn't name the player: `sid` is our matched session, if any). */
export interface RobloxSession {
	id: string;
	sid: string | null;
	job: string;
	placeId: number | null;
	/** How sure the match to our session is: sure, likely (a clear gap to the next candidate) or unsure. */
	confidence: "sure" | "likely" | "unsure" | null;
	startedAt: string | null;
	stoppedAt: string | null;
	durationMs: number | null;
	/** Crashed, Ended or Active. */
	exitReason: string | null;
	platform: string | null;
	os: string | null;
	minFps: number | null;
	memoryMb: number | null;
	memoryPct: number | null;
	deviceRamMb: number | null;
}

/** Roblox's own status of a gone server (crashed, out_of_memory, developer_restarted, shut_down...). */
export interface RobloxServerStatus {
	job: string;
	status: string | null;
	terminatedAt: string | null;
	memoryMb: number | null;
	frameRate: number | null;
	region: string | null;
	sessions: number;
	crashed: number;
}

/** Roblox's game server crash dumps (GET /v1/roblox/crash-dumps...; the backend's optional sync, Experimental API). */
export interface CrashDumpState {
	configured: boolean;
	error: string | null;
	lastSyncAt: string | null;
	pausedUntil: string | null;
	dumps: number;
	matched: number;
}

export interface CrashDump {
	dumpId: string;
	placeId: number | null;
	placeVersion: number | null;
	engineVersion: string | null;
	uptimeS: number | null;
	crashedAt: string | null;
	jobId: string | null;
	/** How it was tied to the server: job (its dump named the JobId), likely, unsure; null = unmatched. */
	match: "job" | "likely" | "unsure" | null;
	artifact: string | null;
	branch: string | null;
	channel: string | null;
	generation: number | null;
	kernel: string | null;
	serverType: string | null;
	hasDetail: boolean;
	detailBytes: number | null;
	extra: Record<string, string | number | boolean>;
}

export interface CrashDumpWithDetail extends CrashDump {
	detail: unknown;
}

export interface BuildCrashes {
	artifact: string;
	branch: string | null;
	channel: string | null;
	crashes: number;
	servers: number;
	kernels: string[];
	generations: number[];
	firstAt: string | null;
	lastAt: string | null;
}

export interface RobloxClientLogs {
	sessionId: string;
	jobId: string;
	placeId: number;
	logs: RobloxServerLog[];
	nextPageToken: string | null;
	cached: boolean;
}

/** GET /v1/roblox/analytics/acquisition: Creator Hub's acquisition numbers from Roblox's Analytics Query API (cached 1 h). */
export interface RobloxAcquisitionPeriod {
	from: string;
	to: string;
	daysWithData: number;
	/** "Play through rate (home recommendations)", mean of the days, a fraction; null without data. */
	playThroughHome: number | null;
	/** "Qualified play through rate per user" (every source), mean of the days, a fraction. */
	qualifiedPlayThrough: number | null;
	/** Users who saw the game's tile (unique per day), summed over the days. */
	impressions: number;
	/** Users with a qualified play (unique per day), summed over the days. */
	qualifiedPlays: number;
}

export interface RobloxAcquisitionDay {
	day: string;
	playThroughHome: number | null;
	qualifiedPlayThrough: number | null;
	impressions: number | null;
	qualifiedPlays: number | null;
}

export interface RobloxAcquisitionSource {
	source: string;
	label: string;
	impressions: number;
	qualifiedPlays: number;
	rate: number | null;
}

export type DemographicDimension = "country" | "language" | "accountAge" | "premium" | "device";

export interface DemographicRow {
	/** ISO country code, language code, account-age bucket, "true"/"false", device; null = the join didn't say. */
	value: string | null;
	players: number;
	share: number;
}

/** The `demographics` query: who plays, from our own join events. */
export interface DemographicsResult {
	from: string;
	to: string;
	players: number;
	dimensions: Record<DemographicDimension, DemographicRow[]>;
}

export type RobloxDemographicBreakdown = "AgeGroupV2" | "Gender" | "Locale" | "Country" | "Platform" | "OperatingSystem";

export interface RobloxDemographicRow {
	value: string;
	label: string;
	users: number;
	share: number;
}

/** GET /v1/roblox/demographics: Creator Hub's Demographics cards (DailyActiveUsers per breakdown). */
export interface RobloxDemographics {
	source: "roblox";
	window: { from: string; to: string; days: number; note?: string };
	metric: "DailyActiveUsers";
	applied: { filter: "device" | "players" | "country"; dimension: "Platform" | "IsNewUser" | "Country"; values: string[] }[];
	notApplied: { filter: "device" | "players" | "country"; reason: string }[];
	breakdowns: Record<RobloxDemographicBreakdown, { rows: RobloxDemographicRow[]; total: number } | { error: string }>;
	fetchedAt: string;
	cached: boolean;
}

export interface RobloxAcquisition {
	source: "roblox";
	days: number;
	metrics: Record<"playThroughHome" | "qualifiedPlayThrough" | "impressions" | "qualifiedPlays", string>;
	current: RobloxAcquisitionPeriod;
	previous: RobloxAcquisitionPeriod;
	daily: RobloxAcquisitionDay[];
	sources: RobloxAcquisitionSource[];
	fetchedAt: string;
	cached: boolean;
}

/** GET /v1/roblox/products: a game pass or developer product, asked from Roblox by the backend (cached 1 h). */
export interface RobloxProductInfo {
	type: "gamepass" | "product";
	id: number;
	/** ok: Roblox answered; not_found: Roblox has no such item; unavailable: Roblox didn't answer. */
	status: "ok" | "not_found" | "unavailable";
	name: string | null;
	/** Robux; null when Roblox gives none (e.g. off sale). */
	price: number | null;
	forSale: boolean | null;
	/** An https icon on Roblox's CDN (*.rbxcdn.com). */
	icon: string | null;
}

// Backend stats (GET /v1/admin/stats): the server's own metrics for the explorer's Backend stats page -------------------

export interface LatencySummary {
	count: number;
	p50: number | null;
	p90: number | null;
	p99: number | null;
	max: number | null;
	avg: number | null;
}

export type RouteGroup = "ingest" | "errors-in" | "fleet-in" | "long-poll" | "stream" | "query" | "sql" | "rollups" | "errors" | "fleet" | "roblox" | "auth" | "admin" | "health" | "explorer" | "other";

/** One second (or one minute) of the server's work. */
export interface StatsBucket {
	at: number;
	requests: number;
	status: { "2xx": number; "3xx": number; "4xx": number; "5xx": number };
	latency: LatencySummary;
	duckdb: { queries: number; latency: LatencySummary; rowsLoaded: number };
	sqlite: { reads: number; writes: number };
	ingest: { rows: number; bytes: number };
	memory: { rssMb: number; heapMb: number; heapTotalMb: number; externalMb: number } | null;
	cpuPercent: number | null;
	loopLagMs: number | null;
}

export interface RouteStats {
	group: RouteGroup;
	requests: number;
	errors: number;
	latency: LatencySummary;
}

export type StatsWindow = "1m" | "5m" | "15m" | "1h";

export interface BackendStats {
	now: number;
	uptimeSeconds: number;
	state: "ready" | "handover" | "failed" | "stopping";
	version: string;
	runtime: string;
	/** Per second, averaged over the last `seconds` whole seconds. */
	rates: { seconds: number; requests: number; errors: number; duckQueries: number; rowsIn: number; rowsLoaded: number; sqliteReads: number; sqliteWrites: number };
	sample: { rssMb: number; heapMb: number; heapTotalMb: number; externalMb: number; cpuPercent: number; loopLagMs: number } | null;
	latency: { recent: LatencySummary; window: LatencySummary };
	duckdb: { recent: LatencySummary; window: LatencySummary };
	totals: { requests: number; errors: number; duckQueries: number; rowsIn: number; bytesIn: number; rowsLoaded: number; sqliteReads: number; sqliteWrites: number; since: number };
	/** Per second, the last 2 minutes (a missing second: nothing happened). */
	seconds: StatsBucket[];
	/** Per minute, the last hour. */
	minutes: StatsBucket[];
	window: StatsWindow;
	routes: RouteStats[];
	/** Ingest backpressure (missing on servers before it): 503 busy refusals since start, requests in flight now. */
	ingest?: IngestPressure;
	/** Plans/35 C: the queue bucket the ingest nodes write to. Only on a main server (TYPETORCH_ROLE=main); a single server has none. */
	queue?: QueueStats;
}

/** The main server's view of the queue bucket (GET /v1/admin/stats `queue`). */
export interface QueueStats {
	role: "main" | "ingest";
	/** Files waiting in the bucket as last listed, and their bytes. */
	pendingFiles: number;
	pendingBytes: number;
	/** Unix ms of the last load that took bucket files, or null. */
	lastLoadAt?: number | null;
	lastUploadAt?: number | null;
	/** Files loaded from the bucket since start. */
	files: number;
	errors: number;
	lastError: string | null;
	lastErrorAt: number | null;
	bucket: "ok" | "down" | "unknown";
	/** The last listing had more than one page of keys (the backlog is at least this). */
	truncated?: boolean;
	/** Identity rows taken from the bucket since start. */
	identities?: number;
}

export interface IngestPressure {
	/** 503 busy refusals since the process started. */
	busy: number;
	/** Ingest requests in flight now. */
	inflight: number;
	/** Unix ms of the last busy refusal, or null. */
	lastBusyAt: number | null;
}

// Migration (GET / POST /v1/admin/migrate) ------------------------------------------------------------------------------

export type MigrateState = "idle" | "running" | "paused" | "waiting" | "done" | "failed" | "cancelled" | "needs_decision";
export type MigrateStepName = "erased" | "identities" | "fleet" | "events" | "recordings" | "live" | "rollups" | "verify";
/** `sent`: moved to Basin, not counted there (no Basin read settings on this server). */
export type MigrateDayState = "pending" | "importing" | "match" | "missing" | "differs" | "duplicates" | "sent";

export interface MigrateStep {
	name: MigrateStepName;
	state: "pending" | "running" | "done" | "failed";
	done: number;
	total: number;
	note?: string;
}

export interface MigrateDay {
	table: "events" | "recordings";
	/** YYYY-MM-DD (UTC). */
	day: string;
	state: MigrateDayState;
	rowsSource: number;
	rowsTarget: number;
	note: string;
}

/** A move from another server (or to / from a basin): where it is, per step and per day. Times are unix ms. */
export interface MigrateStatus {
	state: MigrateState;
	direction: "from-backend" | "from-basin" | "to-basin" | null;
	/** An old server, Basin (its bucket and namespace), or this server (a move to Basin). */
	source: { kind: "backend"; url: string } | { kind: "basin"; bucket: string; namespace: string } | { kind: "local" } | null;
	/** A move to Basin: the streams the rows go to. */
	target?: { kind: "basin"; events: string; recordings: string };
	startedAt: number | null;
	finishedAt: number | null;
	rowsPerSecond: number;
	rowsDone: number;
	rowsTotal: number;
	steps: MigrateStep[];
	days: MigrateDay[];
	waitingFor: string | null;
	/** A move to Basin: a page cut off mid-send waits for resolve (resend or skip). */
	decision: null | MigrateDecision;
	error: string | null;
}

export interface MigrateDecision {
	page: string;
	table: "events" | "recordings";
	day: string;
	rows: number;
	why: string;
	question?: string;
}

export type MigrateAction = "pause" | "resume" | "cancel";

/** POST /v1/admin/migrate { action: "start" }: the old server and its admin token (sent once, never shown again). */
export interface MigrateStartInput {
	from: { kind: "backend"; url: string; token: string };
	rowsPerSecond?: number;
}

/** One entry of the audit log (GET /v1/admin/audit): who did what on the admin side. */
export interface AuditEntry {
	id: number;
	at: string;
	/**
	 * "key <name> (<id>)" (e.g. "key admin (from env) (<id>)"), "roblox user <id> (<name>)", "typetorch.dev user <id> (<name>)",
	 * "anonymous", "server (scheduled)"; old entries may say "admin token".
	 */
	actor: string;
	/** "token": old entries only (the admin token before it became an API key). */
	actorKind: "token" | "roblox" | "typetorch.dev" | "api-key" | "roblox-webhook" | "anonymous" | "system";
	userId: number | null;
	role: "admin" | "web" | "game" | "none";
	via: "bearer" | "cookie" | "signature" | "none";
	ip: string;
	/** sign-in, sign-out, settings.change, access.owners, alert.ack, erasure, backup.download, ... or "<METHOD> <route>". */
	action: string;
	outcome: "ok" | "failed" | "refused";
	status: number | null;
	/** What changed (never a secret: the server redacts them). */
	details: Record<string, unknown> | null;
}

export interface AuditPage {
	entries: AuditEntry[];
	/** The `before` of the next (older) page, or null. */
	next: number | null;
	keepDays: number;
	facets?: { actors: { actor: string; kind: string; entries: number }[]; actions: { action: string; entries: number }[] };
}

export interface AuditFilters {
	actor?: string;
	action?: string;
	outcome?: AuditEntry["outcome"];
	before?: number;
	limit?: number;
}

/** One local backup (GET /v1/admin/backups). */
export interface BackupInfo {
	name: string;
	createdAt: string | null;
	reason: "scheduled" | "manual" | "download" | null;
	bytes: number | null;
	files: number | null;
	duckdb: boolean | null;
}

export interface BackupsStatus {
	dir: string;
	keep: number;
	/** Hours between scheduled backups; 0 = none. */
	everyHours: number;
	running: boolean;
	last: { at: string; ok: boolean; reason: string; name?: string; error?: string } | null;
	next: string | null;
	backups: BackupInfo[];
	/** The data disk (null before the first check, or where it can't be measured). */
	disk: DiskStatus | null;
}

/** Plans/30: a join row that came from a notification tap, and its raw join data (`jd`; null when none was stored). */
export interface NotifyUserOpen {
	nid: string;
	at: string;
	t: number;
	sid: string;
	jd: Record<string, unknown> | null;
}

// Explain this change (the `explain` query) ---------------------------------------------------------------------------------

export type ExplainDimension = "device" | "country" | "language" | "accountAge" | "premium" | "source" | "build" | "branch" | "playerType";
export type ExplainMetric =
	| "players"
	| "dau"
	| "newPlayers"
	| "returningPlayers"
	| "sessions"
	| "playtime"
	| "playtimePerPlayer"
	| "sessionsPerPlayer"
	| "avgSession"
	| "d1"
	| "payerConversion"
	| "robuxPerPlayer"
	| "revenuePerPlayer";
export type ExplainUnit = "players" | "sessions" | "hours" | "minutes" | "share" | "robux" | "number";

export interface ExplainWithin {
	dimension: ExplainDimension;
	value: string | null;
}

export interface ExplainSegment {
	/** null = not sent (or the `other` row). */
	value: string | null;
	other?: true;
	segments?: number;
	baseline: { players: number; value: number | null; share: number };
	current: { players: number; value: number | null; share: number };
	contribution: number;
	/** The segment itself got better or worse (counts: its whole change). */
	rate: number;
	/** Its share of players changed (0 for counts). */
	mix: number;
	shareOfChange: number | null;
	/** Fewer than minPlayers in a window: shown, not to be trusted. */
	small: boolean;
}

/** The `explain` query: a metric in two windows, split by segment into rate and mix effects. */
export interface ExplainResult {
	metric: ExplainMetric;
	kind: "ratio" | "count";
	unit: ExplainUnit;
	within: ExplainWithin | null;
	minPlayers: number;
	current: { from: string; to: string; value: number; players: number };
	baseline: { from: string; to: string; value: number; players: number };
	change: number;
	relative: number | null;
	dimensions: { dimension: ExplainDimension; segments: ExplainSegment[]; total: number }[];
}

// Access: API keys, roles, users (plans/38) ---------------------------------------------------------------------------

/**
 * A key (GET /v1/admin/keys): never its secret or hash. Keys saved from the environment's tokens ("admin (from env)", ...)
 * are listed like any other, carry `origin`, and are revocable (revoking locks that env value out).
 */
export interface AccessKey {
	id: string;
	name: string;
	roles: string[];
	permissions: Permission[];
	/** The old role (plans/31), kept for older clients; "none" when no old role fits. */
	role: string;
	createdAt: string;
	createdBy: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
	/** Always false now (env keys are ordinary keys with `origin`); kept for older backends. */
	builtIn: boolean;
	/** Set on a key saved from an environment token. */
	origin?: "env:admin" | "env:fleet" | "env:fleet-previous" | "env:lookup";
	/** What the key is, in plain words (env keys). */
	about?: string;
	/** The old value of a regenerated key: the new key's id. It stops at `expiresAt`. */
	replacedBy?: string;
}

/** POST /v1/admin/keys: the key itself, shown once. */
export interface CreatedKey {
	id: string;
	key: string;
	name: string;
	roles: string[];
	permissions: Permission[];
	createdAt: string;
	expiresAt: string | null;
}

/** POST /v1/admin/keys/<id>/regenerate: the new key, shown once, and the one it replaces. */
export interface RegeneratedKey extends CreatedKey {
	/** `env`: the environment variable that still holds the old value. */
	replaced: { id: string; name: string; stopsAt: string; origin?: string; env?: string };
	note?: string;
}

export interface AccessRole {
	name: string;
	description: string;
	permissions: Permission[];
	builtIn: boolean;
	/** false for the fixed built-in roles (admin, fleet); the other built-ins have an editable permission set. */
	editable: boolean;
	/** Active keys and users in it. */
	keys: number;
	users: number;
	createdAt: string | null;
	createdBy: string | null;
	updatedAt: string | null;
}

export interface PermissionInfo {
	name: Permission;
	description: string;
}

/** GET /v1/admin/roles. */
export interface RoleList {
	roles: AccessRole[];
	permissions: PermissionInfo[];
}

/** Where a user row came from: added in the explorer (or the CLI's `users add`), the CLI's owner sync, or migrated once. */
export type AccessUserSource = "explorer" | "cli" | "migrated";

export interface AccessUser {
	userId: number;
	/** From Roblox; null when not known, missing on an older backend. */
	name?: string | null;
	displayName?: string | null;
	avatar?: string | null;
	roles: string[];
	permissions: Permission[];
	source: AccessUserSource;
	note: string;
	addedAt: string | null;
	addedBy: string | null;
}
