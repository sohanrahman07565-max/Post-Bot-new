import fs from 'node:fs';
import path from 'node:path';
import {GoogleGenAI, ThinkingLevel, Type} from '@google/genai';
import {linkFile} from './instabox.ts';

// Separate opt-in for /ai. Never read a billing-enabled environment key implicitly.
export const geminiFile = linkFile + '.gemini';
const models = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
export function readAdminGemini() {
  if (!fs.existsSync(geminiFile)) return null;
  try {
    const {model,apiKey} = JSON.parse(fs.readFileSync(geminiFile,'utf8'));
    if (models.includes(model) && typeof apiKey === 'string' && apiKey.trim())
      return {model:String(model),apiKey};
  } catch {}
  console.warn('Invalid /ai configuration. Run bash setup-gemini.sh again.');
  return null;
}

export async function enableAdminGemini(raw:string) {
  const apiKey = raw.trim();
  if (!apiKey || /\s/.test(apiKey)) throw Error('Invalid key');
  const ai = new GoogleGenAI({apiKey});
  for (const model of models) {
    try {
      // Synthetic Bengali request only. Do not change the active config until verified.
      const result = await ai.models.generateContent({
        model, contents:'আমার বট এখন কেমন চলছে? সঠিক টুল ব্যবহার করো।',
        config:{httpOptions:{timeout:30000,retryOptions:{attempts:1}},thinkingConfig:{thinkingLevel:ThinkingLevel.LOW},
          tools:[{functionDeclarations:[
            {name:'get_bot_status',description:'Check current bot status',parameters:{type:Type.OBJECT,properties:{}}},
            {name:'list_channels',description:'List connected channels',parameters:{type:Type.OBJECT,properties:{}}}
          ]}]}
      });
      if (result.functionCalls?.[0]?.name !== 'get_bot_status') throw Error('Tool check failed');
      fs.mkdirSync(path.dirname(geminiFile),{recursive:true,mode:0o700});
      const tmp = geminiFile+'.'+process.pid;
      fs.writeFileSync(tmp,JSON.stringify({model,apiKey}),{mode:0o600,flag:'wx'});
      fs.renameSync(tmp,geminiFile);
      return model;
    } catch (err:any) {
      if (err?.status !== 404 || model === models.at(-1)) throw err;
    }
  }
}

// Remove common credential formats from text before sending /ai data to Google.
// Arbitrary project files can still contain private data. Setup warns about this.
export function maskAdminSecrets(value:string) {
  return value.replace(/\b(?:\d{6,12}:[A-Za-z0-9_-]{25,}|(?:ibk_|ibp_|AIza|ghp_|github_pat_|sk-)[A-Za-z0-9_-]{8,})/g,'[REDACTED]')
    .replace(/((?:[\w-]*(?:token|password|api[_-]?key|secret)|authorization)["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',;]+/gi,'$1[REDACTED]');
}
