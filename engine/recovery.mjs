import { lstat, readdir, readFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolveStaticFile } from './static.mjs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
// Already-compressed assets gain little from another deflate pass. Keep editable
// HTML, CSS, JS, SVG and Markdown compressed; ZIP still checks every entry's CRC.
const storedExtensions = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'woff', 'woff2', 'mp4', 'webm', 'mp3', 'ogg', 'zip', 'gz']
  .flatMap(ext => ['.' + ext, '.' + ext.toUpperCase()]).join(':');

async function projectDirectory(dir) {
  const project=path.join(dir,'project');
  if(!(await lstat(project)).isDirectory())throw Error('Invalid saved project directory');
  return project;
}

async function validatePackageEntries(project) {
  const pending=[project];
  while(pending.length){
    const dir=pending.pop();
    for(const entry of await readdir(dir,{withFileTypes:true})){
      if(dir===project&&(entry.name==='site-model.json'||entry.name.startsWith('.ssg-')))continue;
      const file=path.join(dir,entry.name);
      if(entry.isDirectory())pending.push(file);
      else if(!entry.isFile())throw Error('Packages require regular files and directories: '+path.relative(project,file));
    }
  }
}

export async function packageProject(dir) {
  await validatePackageEntries(await projectDirectory(dir));
  const partial=path.join(dir,'website.'+randomUUID()+'.partial.zip');
  try {
    await run('zip', ['-q1r', '-n', storedExtensions, partial, 'project', '-x', 'project/site-model.json', 'project/.ssg-*', 'project/.ssg-*/*'], { cwd: dir, timeout: 900000 });
    await run('unzip', ['-tq', partial], { timeout: 900000 });
    await rename(partial,path.join(dir,'website.zip'));
  } finally {
    await rm(partial,{force:true});
  }
}

export async function validatePreparedOutput(dir, report) {
  if (!['verified-within-scope', 'needs-review', 'failed-quality-checks'].includes(report?.status) || !report.pages?.length)
    throw Error('No verified migration report to package');
  const root=path.join(await projectDirectory(dir),'output');
  if(!(await lstat(root)).isDirectory())throw Error('Invalid saved output directory');
  for (const page of report.pages.filter(p => p.status === 200)) {
    if (typeof page.route !== 'string' || !page.route.startsWith('/')) throw Error('Invalid saved route');
    const name = page.route.endsWith('/') || !path.posix.extname(page.route) ? path.posix.join(page.route, 'index.html') : page.route;
    try { await resolveStaticFile(root,name); }
    catch { throw Error('Saved output is missing; rebuild before packaging'); }
  }
}

// A packaging/metadata failure must not force a new crawl or masquerade as good fidelity.
export async function recoverCompleted(dir) {
  try {
    const checkpoint = JSON.parse(await readFile(path.join(dir, 'checkpoint.json')));
    if (checkpoint.stage !== 'Preparing download') return null;
    const report = JSON.parse(await readFile(path.join(dir, 'report.json')));
    if (!['verified-within-scope', 'needs-review', 'failed-quality-checks'].includes(report.status) || !report.pages?.length) return null;
    await validatePreparedOutput(dir, report);
    const archive=path.join(dir,'website.zip');
    if(!(await lstat(archive)).isFile())return null;
    const archived=await run('unzip',['-p',archive,'project/migration-report.json'],{maxBuffer:8e6});
    if (JSON.stringify(JSON.parse(archived.stdout)) !== JSON.stringify(report)) return null;
    await run('unzip', ['-tq', archive], { timeout: 900000 });
    return report;
  } catch { return null; }
}
