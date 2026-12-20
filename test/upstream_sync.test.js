'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { loadRepoConfig, getTranslationAssetName } = require('../scripts/repo_config');
const { configureRepository } = require('../scripts/configure_repo');
const {
    applyTwGlossary,
    mergeDictionaries,
    mergeRuntimeRules,
    mergeRuntimeRulesWithReport,
    diffEngineHashes,
    bumpPatchSemver,
    runSync
} = require('../scripts/sync_upstream');
const { fetchLatestRelease } = require('../scripts/auto_updater');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agtw-sync-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('repo_config loads valid slug and builds matching asset filename', () => {
    const cfg = loadRepoConfig();
    assert.match(cfg.repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
    assert.equal(getTranslationAssetName('v1.2.3'), `${cfg.assetPrefix}-v1.2.3.zip`);
});

test('fetchLatestRelease blocks any repository other than configured repo', async () => {
    await assert.rejects(
        fetchLatestRelease('untrusted/other-repo'),
        /Blocked untrusted release metadata URL/
    );
});

test('applyTwGlossary normalizes Mainland/non-TW software terms to zh-TW', () => {
    const glossary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'tw_glossary.json'), 'utf8'));
    assert.equal(applyTwGlossary('管理許可證與書簽', glossary), '管理授權與書籤');
    assert.equal(applyTwGlossary('捕獲主控台網頁端更改', glossary), '擷取主控台網頁版變更');
    assert.equal(applyTwGlossary('透過協議遷移儲存庫，無需配置插件', glossary), '透過協定移轉存放庫，無須設定外掛程式');
});

test('mergeDictionaries preserves atonnyshen TW fixes, normalizes new qqxpee keys, and applies personal overrides last', () => {
    const glossary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'tw_glossary.json'), 'utf8'));
    const qqxpee = {
        dicts: {
            'common.json': {
                'Choose a license': '选择许可证',
                'Capture browser bookmark': '捕获浏览器书签',
                'goal': '目标'
            }
        },
        dictsTw: {
            'common.json': {
                'Choose a license': '選擇許可證',
                'Capture browser bookmark': '捕獲瀏覽器書簽',
                'goal': '目標'
            }
        }
    };
    const atonnyshen = {
        dicts: {
            'common.json': {
                'Choose a license': '选择许可证'
            }
        },
        dictsTw: {
            'common.json': {
                'Choose a license': '選擇授權'
            }
        }
    };
    const overrides = {
        termReplacements: {},
        exactOverrides: {
            'Capture browser bookmark': '擷取瀏覽器書籤（自訂）'
        }
    };

    const result = mergeDictionaries({ qqxpee, atonnyshen, glossary, overrides });
    assert.equal(result.mergedTw['common.json']['Choose a license'], '選擇授權');
    assert.equal(result.mergedTw['common.json']['Capture browser bookmark'], '擷取瀏覽器書籤（自訂）');
    assert.equal(Object.hasOwn(result.mergedTw['common.json'], 'goal'), false, 'Reserved slash command must be skipped');
    assert.equal(result.skippedNeedsReview.length, 0);
});

test('runSync detects dict-only auto-publish vs engine-change PR review', async (t) => {
    const root = makeTempDir(t);
    const qDir = path.join(root, 'qqxpee');
    const aDir = path.join(root, 'atonnyshen');
    const projDir = path.join(root, 'project');

    const dictFiles = ['common.json', 'menu_nav.json', 'page_agents.json', 'page_main.json', 'page_mcp_knowledge.json', 'page_settings.json'];
    for (const base of [qDir, aDir, projDir]) {
        fs.mkdirSync(path.join(base, 'dicts'), { recursive: true });
        fs.mkdirSync(path.join(base, 'dicts_tw'), { recursive: true });
        for (const f of dictFiles) {
            fs.writeFileSync(path.join(base, 'dicts', f), JSON.stringify({ [`Init ${f}`]: `初始 ${f}` }, null, 2));
            fs.writeFileSync(path.join(base, 'dicts_tw', f), JSON.stringify({ [`Init ${f}`]: `初始 ${f}` }, null, 2));
        }
    }
    fs.mkdirSync(path.join(qDir, 'src'), { recursive: true });
    for (const rel of ['localization_engine.js', 'src/asar_patcher.js', 'src/main_patches.js', 'src/preload_runtime.js']) {
        fs.writeFileSync(path.join(qDir, rel), `// ${rel} v1`);
    }
    fs.mkdirSync(path.join(aDir, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'rules'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'rules', 'runtime_rules.json'), path.join(aDir, 'rules', 'runtime_rules.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'rules', 'runtime_rules.json'), path.join(projDir, 'rules', 'runtime_rules.json'));
    fs.mkdirSync(path.join(projDir, 'config'), { recursive: true });
    for (const cfgFile of ['repo.config.json', 'tw_glossary.json', 'tw_overrides.json']) {
        fs.copyFileSync(path.join(REPO_ROOT, 'config', cfgFile), path.join(projDir, 'config', cfgFile));
    }
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));

    // Baseline sync
    const first = await runSync({ repoRoot: projDir, write: true, qqxpeeDir: qDir, atonnyshenDir: aDir });
    assert.equal(first.engineChanged, false);

    // Add a new string in qqxpee only (dict-only update)
    const nextCommonSc = { 'Init common.json': '初始 common.json', 'Manage License': '管理许可证' };
    const nextCommonTw = { 'Init common.json': '初始 common.json', 'Manage License': '管理許可證' };
    fs.writeFileSync(path.join(qDir, 'dicts', 'common.json'), JSON.stringify(nextCommonSc, null, 2));
    fs.writeFileSync(path.join(qDir, 'dicts_tw', 'common.json'), JSON.stringify(nextCommonTw, null, 2));

    const second = await runSync({
        repoRoot: projDir,
        write: true,
        bumpTranslationVersion: true,
        qqxpeeDir: qDir,
        atonnyshenDir: aDir
    });
    assert.equal(second.dictChanged, true);
    assert.equal(second.engineChanged, false);
    assert.equal(second.autoPublishAllowed, true);
    assert.equal(second.nextTranslationVersion, '1.0.1');
    const writtenTw = JSON.parse(fs.readFileSync(path.join(projDir, 'dicts_tw', 'common.json'), 'utf8'));
    assert.equal(writtenTw['Manage License'], '管理授權');

    // Modify upstream engine JS -> must block auto-publish and require PR review,
    // and once written into the PR branch state, subsequent runs at the same commit do not loop
    fs.writeFileSync(path.join(qDir, 'src/preload_runtime.js'), '// preload_runtime.js v2');
    const third = await runSync({
        repoRoot: projDir,
        write: true,
        bumpTranslationVersion: true,
        qqxpeeDir: qDir,
        atonnyshenDir: aDir
    });
    assert.equal(third.engineChanged, true);
    assert.deepEqual(third.changedEngineFiles, ['src/preload_runtime.js']);
    assert.equal(third.needsReview, true);
    assert.equal(third.autoPublishAllowed, false);

    const fourth = await runSync({
        repoRoot: projDir,
        write: false,
        qqxpeeDir: qDir,
        atonnyshenDir: aDir
    });
    assert.equal(fourth.engineChanged, false, 'Recorded engineHashes in merged PR must prevent infinite PR re-opening');
});

test('mergeRuntimeRules applies personal termReplacements to dynamic rules', () => {
    const sample = {
        schemaVersion: 1,
        protected: { lowerWordsExclude: [], modelEffortLabels: [], slashCommands: [] },
        scopedMaps: { swarm: { Render: { sc: '渲染', tw: '算繪' } } },
        dynamicRules: [{ id: 'r1', pattern: '^Render\\s+(.+)$', flags: 'i', sc: '渲染 {1}', tw: '算繪 {1}' }],
        attrDynamicRules: []
    };
    const merged = mergeRuntimeRules(sample, sample, { termReplacements: { '算繪': '渲染' } });
    assert.equal(merged.scopedMaps.swarm.Render.tw, '渲染');
    assert.equal(merged.dynamicRules[0].tw, '渲染 {1}');
});

test('configureRepository updates config, macOS installer, and README atomically', (t) => {
    const dir = makeTempDir(t);
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'config', 'repo.config.json'), path.join(dir, 'config', 'repo.config.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'install_macos_autowatcher.sh'), path.join(dir, 'install_macos_autowatcher.sh'));
    fs.copyFileSync(path.join(REPO_ROOT, 'README.md'), path.join(dir, 'README.md'));

    const updated = configureRepository({ repo: 'demo-user/my-ag-tw', repoRoot: dir });
    assert.equal(updated.repo, 'demo-user/my-ag-tw');
    assert.equal(updated.assetPrefix, 'my-ag-tw-translations');
    assert.match(
        fs.readFileSync(path.join(dir, 'install_macos_autowatcher.sh'), 'utf8'),
        /https:\/\/github\.com\/demo-user\/my-ag-tw\.git/
    );
    assert.match(
        fs.readFileSync(path.join(dir, 'README.md'), 'utf8'),
        /demo-user\/my-ag-tw/
    );
});

test('bumpPatchSemver and diffEngineHashes work cleanly', () => {
    assert.equal(bumpPatchSemver('1.0.0'), '1.0.1');
    assert.equal(bumpPatchSemver('2.3.9'), '2.3.10');
    assert.deepEqual(
        diffEngineHashes({ 'src/main_patches.js': 'aaa' }, { 'src/main_patches.js': 'bbb' }),
        ['src/main_patches.js']
    );
});

test('mergeDictionaries applies personal overrides and allowForbiddenTerms BEFORE Pass 2 validation', () => {
    const res = mergeDictionaries({
        atonnyshen: { dicts: { 'common.json': {} }, dictsTw: { 'common.json': {} } },
        qqxpee: {
            dicts: { 'common.json': { 'GPU Renderer': 'GPU 渲染器', 'Custom Widget': '自定义小部件' } },
            dictsTw: { 'common.json': { 'GPU Renderer': 'GPU 算繪器', 'Custom Widget': '自定義小部件' } }
        },
        glossary: { exactReplacements: [], regexReplacements: [] },
        overrides: {
            allowForbiddenTerms: ['渲染'],
            termReplacements: { '算繪': '渲染' },
            exactOverrides: { 'Custom Widget': '自訂元件' }
        }
    });
    assert.equal(res.skippedNeedsReview.length, 0, 'personal overrides must rescue candidates before validation');
    assert.equal(res.mergedTw['common.json']['GPU Renderer'], 'GPU 渲染器');
    assert.equal(res.mergedTw['common.json']['Custom Widget'], '自訂元件');
});

test('mergeDictionaries dynamically discovers versioned page_v*.json files and deduplicates against qqxpee', () => {
    const res = mergeDictionaries({
        atonnyshen: {
            dicts: {
                'common.json': {},
                'page_v242.json': { 'Microphone access denied.': '麦克风访问权限已被拒绝。' }
            },
            dictsTw: {
                'common.json': {},
                'page_v242.json': { 'Microphone access denied.': '麥克風存取權限已遭拒絕。' }
            }
        },
        qqxpee: {
            dicts: {
                'common.json': {},
                'page_main.json': { 'Microphone access denied.': '麦克风访问权限已被拒绝。' }
            },
            dictsTw: {
                'common.json': {},
                'page_main.json': { 'Microphone access denied.': '麥克風存取權限已被拒絕。' }
            }
        },
        glossary: { exactReplacements: [], regexReplacements: [] },
        overrides: { allowForbiddenTerms: [], termReplacements: {}, exactOverrides: {} }
    });
    assert.equal(res.skippedNeedsReview.length, 0, 'atonnyshen page_v242.json entry must deduplicate qqxpee passive-voice duplicate');
    assert.equal(res.mergedTw['page_v242.json']['Microphone access denied.'], '麥克風存取權限已遭拒絕。');
    assert.equal('Microphone access denied.' in (res.mergedTw['page_main.json'] || {}), false);
});

test('mergeRuntimeRulesWithReport isolates unsupported transforms, preserves prior working rules, and guards root schemaVersion', () => {
    const current = {
        schemaVersion: 1,
        protected: { lowerWordsExclude: [], modelEffortLabels: [], slashCommands: [] },
        scopedMaps: { swarm: { Render: { sc: '渲染', tw: '算繪' } } },
        dynamicRules: [
            { id: 'keep-me', pattern: '^Keep\\s+(\\d+)$', flags: 'i', sc: '保留 {1}', tw: '保留 {1}' },
            { id: 'upgraded-bad', pattern: '^Foo\\s+(\\d+)$', flags: 'i', sc: '舊 {1}', tw: '舊 {1}' }
        ],
        attrDynamicRules: []
    };
    const upstream = {
        schemaVersion: 1,
        unknownSection: { ignored: true },
        protected: { lowerWordsExclude: ['ok', ''], modelEffortLabels: [], slashCommands: [], extraKey: ['x'] },
        scopedMaps: { swarm: { Render: { sc: '渲染', tw: '算繪' } }, unknownScope: { A: { sc: '甲', tw: '甲' } } },
        dynamicRules: [
            { id: 'keep-me', pattern: '^Keep\\s+(\\d+)$', flags: 'i', sc: '保留 {1}', tw: '保留 {1}' },
            { id: 'upgraded-bad', pattern: '^Foo\\s+(\\d+)$', flags: 'i', transforms: { '1': 'futureTransform' }, sc: '新 {1}', tw: '新 {1}' },
            { id: 'brand-new-bad', pattern: '^Bar\\s+(\\d+)$', flags: 'i', transforms: { '1': 'futureTransform' }, sc: '錯 {1}', tw: '錯 {1}' },
            { id: 'brand-new-good', pattern: '^Baz\\s+(\\d+)$', flags: 'i', sc: '好 {1}', tw: '好 {1}' },
            { id: 'bad-tw-rule', pattern: '^Qux\\s+(\\d+)$', flags: 'i', sc: '软件 {1}', tw: '軟件 {1}' }
        ],
        attrDynamicRules: []
    };

    const { rules, skippedRules } = mergeRuntimeRulesWithReport(current, upstream, { termReplacements: { '算繪': '渲染' } });
    assert.equal(rules.scopedMaps.swarm.Render.tw, '渲染');
    const ids = rules.dynamicRules.map(r => r.id);
    assert.ok(ids.includes('keep-me'));
    assert.ok(ids.includes('brand-new-good'));
    assert.equal(rules.dynamicRules.find(r => r.id === 'upgraded-bad').tw, '舊 {1}', 'must fall back to previous valid rule');
    assert.equal(ids.includes('brand-new-bad'), false);
    assert.equal(ids.includes('bad-tw-rule'), false);
    assert.equal(Object.hasOwn(rules, 'unknownSection'), false);
    assert.equal(skippedRules.length >= 5, true);

    const badRoot = mergeRuntimeRulesWithReport(current, { schemaVersion: 2, dynamicRules: [] }, { termReplacements: { '算繪': '渲染' } });
    assert.equal(badRoot.rules.schemaVersion, 1);
    assert.equal(badRoot.rules.dynamicRules.length, 2);
    assert.equal(badRoot.skippedRules[0].section, 'root');
});

test('mergeDictionaries validates Pass 1 entries and allows clean Pass 2 rescue', () => {
    const glossary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'tw_glossary.json'), 'utf8'));
    const res = mergeDictionaries({
        atonnyshen: {
            dicts: { 'common.json': { 'Software': '软件', 'Broken Only': '软体坏词' } },
            dictsTw: { 'common.json': { 'Software': '軟件', 'Broken Only': '软体坏词' } }
        },
        qqxpee: {
            dicts: { 'common.json': { 'Software': '软件', 'Bad Term': '该操作已被拒绝' } },
            dictsTw: { 'common.json': { 'Software': '軟體', 'Bad Term': '該操作已被拒絕' } }
        },
        glossary,
        overrides: { allowForbiddenTerms: [], termReplacements: {}, exactOverrides: {} }
    });
    assert.equal(res.mergedTw['common.json']['Software'], '軟體', 'clean qqxpee entry must rescue rejected atonnyshen entry');
    assert.equal(Object.hasOwn(res.mergedTw['common.json'], 'Broken Only'), false);
    assert.equal(Object.hasOwn(res.mergedTw['common.json'], 'Bad Term'), false);
    assert.equal(res.skippedNeedsReview.length, 2);
    assert.deepEqual(res.skippedNeedsReview.map(x => x.key).sort(), ['Bad Term', 'Broken Only']);
});

test('runSync still auto-publishes valid dict updates when isolated rule/entry items are skipped', async (t) => {
    const root = makeTempDir(t);
    const qDir = path.join(root, 'qqxpee');
    const aDir = path.join(root, 'atonnyshen');
    const projDir = path.join(root, 'project');

    const dictFiles = ['common.json', 'menu_nav.json', 'page_agents.json', 'page_main.json', 'page_mcp_knowledge.json', 'page_settings.json'];
    for (const base of [qDir, aDir, projDir]) {
        fs.mkdirSync(path.join(base, 'dicts'), { recursive: true });
        fs.mkdirSync(path.join(base, 'dicts_tw'), { recursive: true });
        for (const f of dictFiles) {
            fs.writeFileSync(path.join(base, 'dicts', f), JSON.stringify({ [`Init ${f}`]: `初始 ${f}` }, null, 2));
            fs.writeFileSync(path.join(base, 'dicts_tw', f), JSON.stringify({ [`Init ${f}`]: `初始 ${f}` }, null, 2));
        }
    }
    fs.mkdirSync(path.join(qDir, 'src'), { recursive: true });
    for (const rel of ['localization_engine.js', 'src/asar_patcher.js', 'src/main_patches.js', 'src/preload_runtime.js']) {
        fs.writeFileSync(path.join(qDir, rel), `// ${rel} v1`);
    }
    const baseRules = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'rules', 'runtime_rules.json'), 'utf8'));
    fs.mkdirSync(path.join(aDir, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'rules', 'runtime_rules.json'), JSON.stringify(baseRules, null, 2));
    const upstreamRules = JSON.parse(JSON.stringify(baseRules));
    upstreamRules.dynamicRules.push({
        id: 'future-transform-rule',
        pattern: '^Future\\s+(\\d+)$',
        flags: 'i',
        transforms: { '1': 'notSupportedYet' },
        sc: '未来 {1}',
        tw: '未來 {1}'
    });
    fs.writeFileSync(path.join(aDir, 'rules', 'runtime_rules.json'), JSON.stringify(upstreamRules, null, 2));
    fs.mkdirSync(path.join(projDir, 'config'), { recursive: true });
    for (const cfgFile of ['repo.config.json', 'tw_glossary.json', 'tw_overrides.json']) {
        fs.copyFileSync(path.join(REPO_ROOT, 'config', cfgFile), path.join(projDir, 'config', cfgFile));
    }
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ version: '1.1.0' }));

    fs.writeFileSync(path.join(qDir, 'dicts', 'common.json'), JSON.stringify({
        'Init common.json': '初始 common.json',
        'Valid New Item': '管理许可证',
        'Invalid Mainland Item': '请求已被拒绝'
    }, null, 2));
    fs.writeFileSync(path.join(qDir, 'dicts_tw', 'common.json'), JSON.stringify({
        'Init common.json': '初始 common.json',
        'Valid New Item': '管理許可證',
        'Invalid Mainland Item': '請求已被拒絕'
    }, null, 2));

    const result = await runSync({
        repoRoot: projDir,
        write: true,
        bumpTranslationVersion: true,
        qqxpeeDir: qDir,
        atonnyshenDir: aDir
    });
    assert.equal(result.dictChanged, true);
    assert.equal(result.engineChanged, false);
    assert.equal(result.skippedNeedsReviewCount, 1);
    assert.equal(result.skippedRulesNeedsReviewCount, 1);
    assert.equal(result.needsReview, true);
    assert.equal(result.autoPublishAllowed, true, 'isolated skipped items must not block auto-publish of valid dicts');
    assert.equal(result.nextTranslationVersion, '1.1.1');

    const writtenTw = JSON.parse(fs.readFileSync(path.join(projDir, 'dicts_tw', 'common.json'), 'utf8'));
    assert.equal(writtenTw['Valid New Item'], '管理授權');
    assert.equal(Object.hasOwn(writtenTw, 'Invalid Mainland Item'), false);
    const writtenRules = JSON.parse(fs.readFileSync(path.join(projDir, 'rules', 'runtime_rules.json'), 'utf8'));
    assert.equal(writtenRules.dynamicRules.some(r => r.id === 'future-transform-rule'), false);
});
