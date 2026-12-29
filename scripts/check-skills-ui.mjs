import { build } from 'esbuild';
import { chromium } from 'playwright';
import { readFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { css } from './css.mjs';

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: 'tsx',
    contents: `
 import * as React from 'react';
 import {createRoot} from 'react-dom/client';
 import {SkillSettings} from './src/client/SkillSettings';
 import {clientStyles} from './src/client/clientStyles';
 import {dictionaries} from './src/client/locale';
 import schema from './data/skills/trace-diagnose/devdoc.json';
 const style=document.createElement('style');
 style.textContent=clientStyles;
 document.head.append(style);
 const name='trace-diagnose';
 const api={settings:async()=>({}),request:async({request:r})=>{
   if(r.action==='list')return [{name,source:'bundled',available:['bundled','local'],healthy:true}];
   const item=r.edit??r;
   return {name,source:item.source,selected:'bundled',path:'D:/plugins/dev-doc/data/skills/trace-diagnose',version:'0.2.2',latest:null,reusable:{},digest:'b'.repeat(64),binding:'c'.repeat(64),schema,mode:item.mode??'managed',environment:item.environment||'TEST',revision:r.action==='save'?1:0,values:item.values??{},configured:[],files:['SKILL.md','devdoc.json'],content:'Fixture',project:'',connection:'',mismatch:false,checked:false};
 }};
 createRoot(document.getElementById('root')).render(<SkillSettings api={api} workspace={{id:'a',title:'DevDoc'}} t={key=>dictionaries.zh[key]??key} onClose={()=>{}} onChange={()=>{}}/>);
`,
  },
  write: false,
  format: 'iife',
  bundle: true,
  plugins: [css],
  loader: { '.jsonc': 'text', '.svg': 'text' },
});
const theme = (
  await Promise.all(
    ['base.css', 'design-platform.css', 'gradient-shadow-text.css', 'corner-shape.css'].map((n) =>
      readFile('tests/fixtures/dsh-theme/' + n, 'utf8'),
    ),
  )
).join('\n');
await mkdir('.cache/ui', { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [360, 1024]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.setContent(
      '<html><head><style>' +
        theme +
        ' body{margin:0;font:14px system-ui} #root{height:100vh;display:flex}*{box-sizing:border-box}</style></head><body><div id="root"></div></body></html>',
    );
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const panel = page.getByRole('tabpanel');
    const button = (name) => page.getByRole('button', { name, exact: true });
    await button('TEST').waitFor();
    await page.screenshot({ path: '.cache/ui/skills-' + width + '.png' });
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    const url = page.getByRole('textbox', { name: /ES 地址/ });
    await url.fill('https://test.invalid');
    await button('PRE').click();
    assert.equal(await url.inputValue(), '');
    await button('TEST').click();
    assert.equal(await url.inputValue(), 'https://test.invalid');
    await button('更换凭据').click();
    assert.equal(await panel.locator('input[type=password]').count(), 2);
    await url.fill('https://other.invalid');
    assert.equal(await panel.locator('input[type=password]').count(), 0);
    await button('取消').click();
    await button('DSH 本机').click();
    await button('切换来源').click();
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS Skill settings at ' + width + 'px');
  }
} finally {
  await browser.close();
}
