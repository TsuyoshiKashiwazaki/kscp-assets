#!/usr/bin/env node
/**
 * manifest.json 生成スクリプト。
 *
 * 指定オーナーの公開「wp-」リポジトリを巡回し、各々の最新版（GitHub Release 優先、
 * 無ければ最新タグ）・更新内容・日付・ダウンロード URL を 1 つの JSON に集約する。
 * Kashiwazaki SEO ControlPanel はこの 1 ファイルだけを取得して最新版を判定する。
 *
 * 実行: GITHUB_TOKEN=... MANIFEST_OWNER=TsuyoshiKashiwazaki node tools/generate-manifest.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const OWNER = process.env.MANIFEST_OWNER || 'TsuyoshiKashiwazaki';
const TOKEN = process.env.GITHUB_TOKEN || '';
const API = 'https://api.github.com';
const OUT = 'manifest.json';

// セキュリティ更新を示唆するキーワード。ASCII は単語境界一致（'rce' が
// 'source' 等に誤マッチしないように）、多バイト（日本語）は部分一致。
const SECURITY_ASCII = [
	'security', 'vulnerability', 'vulnerabilities', 'cve', 'xss', 'csrf',
	'sql injection', 'injection', 'rce', 'critical', 'exploit',
	'sanitize', 'sanitization', 'open redirect', 'privilege',
	'unauthorized', 'disclosure', 'malicious',
];
const SECURITY_MB = [
	'脆弱性', 'セキュリティ', '緊急',
	'インジェクション', '情報漏洩', '漏えい', '漏洩',
	'オープンリダイレクト', '改ざん', 'なりすまし', '不正アクセス',
];

function headers() {
	const h = {
		Accept: 'application/vnd.github+json',
		'User-Agent': 'kscp-manifest-generator',
		'X-GitHub-Api-Version': '2022-11-28',
	};
	if (TOKEN) {
		h.Authorization = `Bearer ${TOKEN}`;
	}
	return h;
}

async function api(path) {
	const res = await fetch(`${API}${path}`, { headers: headers() });
	if (res.status === 404) {
		return null;
	}
	if (!res.ok) {
		throw new Error(`GitHub API ${path} -> HTTP ${res.status}`);
	}
	return res.json();
}

/** オーナーの全リポジトリをページネーションで取得。 */
async function listRepos() {
	const all = [];
	for (let page = 1; page <= 10; page++) {
		const data = await api(`/users/${encodeURIComponent(OWNER)}/repos?per_page=100&sort=full_name&page=${page}`);
		if (!Array.isArray(data) || data.length === 0) {
			break;
		}
		all.push(...data);
		if (data.length < 100) {
			break;
		}
	}
	return all;
}

function normalizeVersion(tag) {
	if (!tag) {
		return '';
	}
	let v = String(tag).trim().replace(/^[vV]/, '');
	// 末尾の -main / -master / -trunk を除去。
	v = v.replace(/-(main|master|trunk)$/i, '');
	// 作者の運用規約では -dev はタグ命名のみの接尾辞で、公開バージョン番号は X.Y.Z。
	// 配布・比較・表示に -dev を持ち込まない（ダウンロード先は生タグ名を別途使用）。
	v = v.replace(/-dev$/i, '');
	// プレリリース識別子の大小差を version_compare が正しく扱えるよう小文字化。
	v = v.toLowerCase();
	return /^[0-9][0-9A-Za-z.\-]*$/.test(v) ? v : '';
}

function prettifyName(repo) {
	let n = repo.replace(/^wp-(plugin|theme)-/, '').replace(/[-_]+/g, ' ');
	return n.replace(/\b\w/g, (c) => c.toUpperCase());
}

function isSecurity(text) {
	const t = String(text || '');
	for (const k of SECURITY_ASCII) {
		const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		if (new RegExp(`\\b${esc}\\b`, 'i').test(t)) {
			return true;
		}
	}
	return SECURITY_MB.some((k) => t.includes(k));
}

/** バグ修正を示唆するか（ASCII 単語境界 + 多バイト部分一致）。 */
function isBugfix(text) {
	const t = String(text || '');
	if (/\b(fix|fixes|fixed|bug|bugfix|hotfix|patch)\b/i.test(t)) {
		return true;
	}
	return ['修正', '不具合', 'バグ'].some((k) => t.includes(k));
}

/**
 * 1 バージョンの変更ブロックを 4 種類（security / bug / added / update）に分類。
 * added は「### Added」「### 追加」の見出し、update はそれ以外の変更（Changed など）。
 * 1 リリースが複数タイプを含むことがある（例: セキュリティ + バグ + 機能追加）ので
 * 該当するものをすべて返す。Keep a Changelog の ### 見出しを最優先し、
 * 見出しが無い場合のみ本文キーワードで補完する。
 */
function classifyBlock(block) {
	const order = ['security', 'bug', 'added', 'update'];
	const types = new Set();

	// ### 見出しごとに (ラベル, 本文) へ分割。
	const lines = String(block).split(/\r?\n/);
	const sections = [];
	let curLabel = null;
	let curBody = [];
	for (const line of lines) {
		const m = line.match(/^###\s+(.+?)\s*$/);
		if (m) {
			if (null !== curLabel) {
				sections.push({ label: curLabel.toLowerCase(), body: curBody.join('\n') });
			}
			curLabel = m[1];
			curBody = [];
		} else if (null !== curLabel) {
			curBody.push(line);
		}
	}
	if (null !== curLabel) {
		sections.push({ label: curLabel.toLowerCase(), body: curBody.join('\n') });
	}

	if (sections.length) {
		// 構造化ブロック（Keep a Changelog）。見出しラベルで基本分類しつつ、
		// Fixed/Bug 系セクションの本文にセキュリティ語があれば security も付与する
		// （「### Fixed - XSS 脆弱性を修正」の取りこぼし防止）。
		// Added/Changed 等の機能セクション本文は走査しない（「セキュリティ対策」等の
		// 機能説明を security と誤検知しないため）。
		for (const s of sections) {
			if (/security|セキュリティ|脆弱|vulnerab|cve/.test(s.label)) {
				types.add('security');
			} else if (/fix|bug|修正|不具合/.test(s.label)) {
				types.add('bug');
				if (isSecurity(s.body)) {
					types.add('security');
				}
			} else if (/added|追加/.test(s.label)) {
				types.add('added');
				// 「変更・追加」のように 1 つの見出しで両方を兼ねるもの。
				if (/chang|変更/.test(s.label)) {
					types.add('update');
				}
			} else {
				types.add('update');
			}
		}
		return order.filter((k) => types.has(k));
	}
	// 見出しが無い自由記述ブロックのみ、本文キーワードで判定。
	if (isSecurity(block)) {
		types.add('security');
	}
	if (isBugfix(block)) {
		types.add('bug');
	}
	if (!types.size) {
		types.add('update');
	}
	return order.filter((k) => types.has(k));
}

/**
 * 4 種類の分類を、ControlPanel 1.0.3 以前が読む 3 種類（security / bug / update）に直す。
 * 1.0.3 以前は知らない種類を捨てるため、added は update として渡す。
 */
function legacyTypes(kinds) {
	const mapped = new Set(kinds.map((k) => ('added' === k ? 'update' : k)));
	return ['security', 'bug', 'update'].filter((k) => mapped.has(k));
}

/**
 * CHANGELOG.md（Keep a Changelog）または readme.txt（== Changelog ==）を
 * バージョン単位に分解し、各バージョンの種類を付ける。新しい順。
 * - types: security / bug / update（ControlPanel 1.0.3 以前が読む）
 * - kinds: security / bug / added / update（ControlPanel 1.0.4 以降が読む）
 */
function parseChangelog(text) {
	if (!text) {
		return [];
	}
	const lines = String(text).split(/\r?\n/);
	const versions = [];
	let cur = null;
	const flush = () => {
		if (cur) {
			const kinds = classifyBlock(cur.body);
			cur.types = legacyTypes(kinds);
			cur.kinds = kinds;
			delete cur.body;
			versions.push(cur);
		}
	};
	for (const line of lines) {
		// CHANGELOG.md: "## [1.0.6] - 2026-07-01" / "## 1.0.6"
		let m = line.match(/^##\s+\[?v?(\d+(?:\.\d+)+[0-9A-Za-z.\-]*)\]?/);
		// readme.txt: "= 1.0.6 ="
		if (!m) {
			m = line.match(/^=\s*v?(\d+(?:\.\d+)+[0-9A-Za-z.\-]*)\s*=/);
		}
		if (m) {
			flush();
			cur = { version: normalizeVersion(m[1]) || m[1], body: '' };
			continue;
		}
		if (cur) {
			cur.body += `${line}\n`;
		}
	}
	flush();
	// 上限は実在の CHANGELOG を十分カバーする大きさに設定（古い導入版からの
	// スパン合成でセキュリティを取りこぼさないため）。超過分のみ切る。
	if (versions.length > 100) {
		console.error(`note: changelog has ${versions.length} versions, keeping newest 100`);
	}
	return versions.slice(0, 100);
}

/** リポジトリ内のテキストファイルを取得（無ければ空文字）。 */
async function fetchFileText(name, path) {
	const data = await api(`/repos/${OWNER}/${encodeURIComponent(name)}/contents/${encodeURIComponent(path)}`);
	if (!data || Array.isArray(data) || !data.content) {
		return '';
	}
	try {
		return Buffer.from(data.content, data.encoding || 'base64').toString('utf8');
	} catch {
		return '';
	}
}

/**
 * セキュリティ判定・changelog 補完用にドキュメントを収集。
 * Release ノートが無い（タグ運用）リポジトリでも CHANGELOG / README /
 * readme.txt を読むことで、セキュリティ修正を取りこぼさない。
 */
async function gatherDocs(name) {
	const changelog = (await fetchFileText(name, 'CHANGELOG.md')) || (await fetchFileText(name, 'CHANGELOG'));
	const readmeMd = await fetchFileText(name, 'README.md');
	const readmeTxt = await fetchFileText(name, 'readme.txt');
	return {
		changelog,
		all: [changelog, readmeMd, readmeTxt].filter(Boolean).join('\n'),
	};
}

/** 1 リポジトリの最新版情報を取得。 */
async function latestFor(repo) {
	const name = repo.name;
	const docs = await gatherDocs(name);
	let info = null;

	// 1) GitHub Release（最新）。
	const rel = await api(`/repos/${OWNER}/${name}/releases/latest`);
	if (rel && rel.tag_name) {
		const version = normalizeVersion(rel.tag_name);
		if (version) {
			info = {
				version,
				changelog: rel.body || '',
				last_updated: rel.published_at || rel.created_at || '',
				download_url: rel.zipball_url
					|| `https://github.com/${OWNER}/${name}/archive/refs/tags/${encodeURIComponent(rel.tag_name)}.zip`,
				relBody: rel.body || '',
			};
		}
	}
	// 2) Release が無ければ最新タグ。
	if (!info) {
		const tags = await api(`/repos/${OWNER}/${name}/tags?per_page=100`);
		if (Array.isArray(tags) && tags.length > 0) {
			// 最も新しいバージョンを選ぶ（semver 風の単純比較）。
			let best = null;
			for (const t of tags) {
				const v = normalizeVersion(t.name);
				if (!v) {
					continue;
				}
				if (!best || compareVersions(v, best.version) > 0) {
					best = { version: v, tag: t.name };
				}
			}
			if (best) {
				info = {
					version: best.version,
					changelog: '',
					last_updated: repo.pushed_at || '',
					download_url: `https://github.com/${OWNER}/${name}/archive/refs/tags/${encodeURIComponent(best.tag)}.zip`,
					relBody: '',
				};
			}
		}
	}
	// 3) どちらも無ければ収録しない（バージョン不明）。
	if (!info) {
		return null;
	}

	// バージョン別タイプ一覧（新しい順）。CHANGELOG 優先、無ければ Release ノート。
	info.versions = parseChangelog(docs.changelog || info.relBody);
	// 後方互換: is_security は最新バージョンにセキュリティが含まれるか。
	info.is_security = !!(info.versions[0] && info.versions[0].types.includes('security'));
	// changelog が空（タグ運用）なら CHANGELOG 本文で補完。
	if (!info.changelog && docs.changelog) {
		info.changelog = docs.changelog;
	}
	return info;
}

/** バージョンを数値コアとプレリリース部に分解。 */
function splitVersion(v) {
	const m = String(v).match(/^(\d+(?:\.\d+)*)(?:[-.](.+))?$/);
	if (!m) {
		return { nums: [0], pre: '' };
	}
	return { nums: m[1].split('.').map((n) => parseInt(n, 10)), pre: m[2] || '' };
}

/** semver 風比較。数値コア優先、同値なら「プレリリース無し > 有り」。 */
function compareVersions(a, b) {
	const A = splitVersion(a);
	const B = splitVersion(b);
	const len = Math.max(A.nums.length, B.nums.length);
	for (let i = 0; i < len; i++) {
		const x = A.nums[i] || 0;
		const y = B.nums[i] || 0;
		if (x !== y) {
			return x - y;
		}
	}
	if (A.pre === B.pre) {
		return 0;
	}
	if (A.pre === '') {
		return 1; // a は正式版 → 上位
	}
	if (B.pre === '') {
		return -1; // b は正式版 → 上位
	}
	return A.pre < B.pre ? -1 : 1;
}

/** 前回生成した manifest.json（無い・壊れていれば null）。 */
function readPrevious() {
	try {
		return JSON.parse(readFileSync(OUT, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * manifest.json の git 履歴に一度でも現れた slug。
 * git が使えない・履歴が無い場合は空集合（Actions では fetch-depth: 0 で全履歴を取得）。
 */
function historicalSlugs() {
	const names = new Set();
	try {
		const out = execFileSync('git', ['log', '-p', '--unified=0', '--format=', '--', OUT], {
			encoding: 'utf8',
			maxBuffer: 256 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		for (const m of out.matchAll(/^[-+]\s*"slug":\s*"([^"]+)"/gm)) {
			names.add(m[1]);
		}
	} catch {
		// 履歴なしで続行（前回の manifest と各リポジトリの古い版から補う）。
	}
	return names;
}

/**
 * 旧名を問い合わせ、GitHub の改名転送で指定リポジトリ（数値 ID で照合）に
 * たどり着くか。fetch は 301 を自動で追う。
 */
async function redirectsTo(oldName, repoId) {
	const res = await fetch(`${API}/repos/${OWNER}/${encodeURIComponent(oldName)}`, { headers: headers() });
	if (!res.ok) {
		return false;
	}
	const data = await res.json();
	return !!data && data.id === repoId && String(data.name).toLowerCase() !== String(oldName).toLowerCase();
}

/** 最も古いバージョンのタグ（無ければ null）。 */
async function oldestTag(name) {
	const tags = await api(`/repos/${OWNER}/${encodeURIComponent(name)}/tags?per_page=100`);
	if (!Array.isArray(tags)) {
		return null;
	}
	let oldest = null;
	for (const t of tags) {
		const v = normalizeVersion(t.name);
		if (v && t.commit && t.commit.sha && (!oldest || compareVersions(v, oldest.version) < 0)) {
			oldest = { version: v, sha: t.commit.sha };
		}
	}
	return oldest;
}

/**
 * 最も古い版のルートにある PHP ファイル名から、改名前のリポジトリ名の候補を作る。
 * プラグインのメインファイル名は、多くの場合リポジトリ名（または wp-plugin- を除いた名前）と同じ。
 */
async function candidatesFromOldestTag(repo) {
	const out = new Set();
	const tag = await oldestTag(repo.name);
	if (!tag) {
		return out;
	}
	const tree = await api(`/repos/${OWNER}/${encodeURIComponent(repo.name)}/git/trees/${tag.sha}`);
	if (!tree || !Array.isArray(tree.tree)) {
		return out;
	}
	const prefix = /^wp-theme-/i.test(repo.name) ? 'wp-theme-' : 'wp-plugin-';
	const files = tree.tree
		.filter((e) => e.type === 'blob' && /\.php$/i.test(e.path) && !/^(index|uninstall)\.php$/i.test(e.path))
		.map((e) => e.path.replace(/\.php$/i, ''))
		.slice(0, 5);
	for (const base of files) {
		out.add(/^wp-(plugin|theme)-/i.test(base) ? base : `${prefix}${base}`);
	}
	return out;
}

/**
 * リポジトリごとの改名前の名前（former_slugs）を求める。
 * 候補 = 前回 manifest の slug / former_slugs + manifest.json の履歴の slug + 各リポジトリの最も古い版のファイル名。
 * 候補はすべて GitHub の改名転送で同じリポジトリ ID にたどり着くものだけを採用する。
 * 問い合わせに失敗したときは前回の値を引き継ぐ。
 */
async function formerSlugsByRepo(wpRepos, allRepos, previous) {
	const current = new Set(allRepos.map((r) => r.name.toLowerCase()));
	const result = new Map(); // repo.name -> Set
	const add = (name, old) => {
		if (current.has(String(old).toLowerCase())) {
			return;
		}
		if (!result.has(name)) {
			result.set(name, new Set());
		}
		result.get(name).add(old);
	};

	// 前回の値を引き継ぐ（同じ slug の項目のみ）。
	const prevFormer = new Map();
	const shared = historicalSlugs();
	if (previous && Array.isArray(previous.items)) {
		for (const it of previous.items) {
			if (!it || !it.slug) {
				continue;
			}
			shared.add(it.slug);
			if (Array.isArray(it.former_slugs)) {
				prevFormer.set(it.slug, it.former_slugs);
				it.former_slugs.forEach((f) => shared.add(f));
			}
		}
	}
	const sharedGone = [...shared].filter((n) => /^wp-/i.test(n) && !current.has(n.toLowerCase()));

	for (const repo of wpRepos) {
		(prevFormer.get(repo.name) || []).forEach((f) => add(repo.name, f));
		try {
			const own = await candidatesFromOldestTag(repo);
			for (const cand of own) {
				if (cand.toLowerCase() !== repo.name.toLowerCase() && !current.has(cand.toLowerCase())
					&& await redirectsTo(cand, repo.id)) {
					add(repo.name, cand);
				}
			}
		} catch (e) {
			console.error(`skip former names (tags) ${repo.name}: ${e.message}`);
		}
	}

	// 履歴・前回 manifest から消えた名前は、転送先の ID でどのリポジトリの旧名かを決める。
	const byId = new Map(wpRepos.map((r) => [r.id, r.name]));
	for (const old of sharedGone) {
		try {
			const res = await fetch(`${API}/repos/${OWNER}/${encodeURIComponent(old)}`, { headers: headers() });
			if (!res.ok) {
				continue; // 削除・非公開化など。
			}
			const data = await res.json();
			if (data && byId.has(data.id) && String(data.name).toLowerCase() !== old.toLowerCase()) {
				add(byId.get(data.id), old);
			}
		} catch (e) {
			console.error(`skip former names (history) ${old}: ${e.message}`);
		}
	}
	return result;
}

async function main() {
	const previous = readPrevious();
	const repos = await listRepos();
	const wp = repos.filter((r) => /^wp-/i.test(r.name) && !r.archived && !r.disabled);
	const former = await formerSlugsByRepo(wp, repos, previous);
	const items = [];

	for (const repo of wp) {
		try {
			const latest = await latestFor(repo);
			if (!latest) {
				continue; // バージョン判定不能なリポジトリは収録しない。
			}
			const type = /^wp-theme-/i.test(repo.name) ? 'theme' : 'plugin';
			const item = {
				slug: repo.name,
				repo: repo.name,
				type,
				name: prettifyName(repo.name),
				latest_version: latest.version,
				last_updated: latest.last_updated,
				changelog: (latest.changelog || '').slice(0, 4000),
				is_security: latest.is_security,
				versions: latest.versions || [],
				html_url: repo.html_url,
				download_url: latest.download_url,
			};
			// 改名前のリポジトリ名（旧名のフォルダで導入済みのサイトでも照合できるように）。
			if (former.has(repo.name) && former.get(repo.name).size) {
				item.former_slugs = [...former.get(repo.name)].sort();
			}
			items.push(item);
		} catch (e) {
			console.error(`skip ${repo.name}: ${e.message}`);
		}
	}

	items.sort((a, b) => a.slug.localeCompare(b.slug));

	const manifest = {
		schema: 1,
		generated_at: new Date().toISOString(),
		owner: OWNER,
		items,
	};

	writeFileSync(OUT, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
	console.log(`Wrote ${OUT} with ${items.length} items.`);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
