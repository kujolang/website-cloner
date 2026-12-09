import {timingSnapshot} from './timing.mjs';
import path from 'node:path';
import {constants} from 'node:fs';
import {readJSON} from '../engine/json.mjs';
import {readdir, lstat, rm, statfs} from 'node:fs/promises';

export const validBuildId = id => /^[a-f0-9]{48}$/.test(id);
const fail = (message, statusCode) => Object.assign(new Error(message), {statusCode});

export async function buildSubdirectory(root,...parts) {
  let current=root;
  for(const part of parts){
    current=path.join(current,part);
    if(!(await lstat(current)).isDirectory())throw fail('Invalid build directory',400);
  }
  return current;
}

export async function savedBuildJob(dir,id) {
  const file=path.join(dir,'job.json');
  if(!(await lstat(file)).isFile())throw fail('Invalid saved job file',400);
  const job=await readJSON(file,{flags:constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK});
  if(job?.id!==id)throw fail('Saved job ID differs from its directory',409);
  return job;
}

export function createBuildStore(root, {protectedBuild = () => false, current = () => null, previewOrigin = 'http://127.0.0.1:4311'} = {}) {
  const deleting = new Set(), editing = new Set(), sizes = new Map();
  const isBusy = id => deleting.has(id) || editing.has(id) || protectedBuild(id);
  async function directory(id) {
    if (!validBuildId(id)) throw fail('Invalid build ID', 400);
    return buildSubdirectory(root,id);
  }
  async function bytes(dir) {
    let total = 0;
    const pending = [];
    async function flushFiles() {
      const stats = await Promise.all(pending);
      for (const info of stats) total += info.size;
      pending.length = 0;
    }
    for (const entry of await readdir(dir, {withFileTypes:true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (pending.length) await flushFiles();
        total += await bytes(file);
      } else {
        pending.push(lstat(file));
        if (pending.length === 16) await flushFiles();
      }
    }
    if (pending.length) await flushFiles();
    return total;
  }
  return {
    deleting,
    directory,
    isEditing:id=>editing.has(id),
    invalidate:id=>sizes.delete(id),
    async edit(id,update) {
      if (isBusy(id)) throw fail('This build is being changed. Wait for that operation to finish.',409);
      editing.add(id);
      sizes.delete(id);
      try {
        const dir=await directory(id);
        const job=await savedBuildJob(dir,id);
        if (job.status!=='complete') throw fail('Migration is not ready',409);
        return await update(dir);
      } finally { editing.delete(id); }
    },
    async list() {
      const builds = [];
      const entries=await readdir(root);
      const present=new Set(entries);
      for(const id of sizes.keys())if(!present.has(id))sizes.delete(id);
      for (const id of entries) {
        if (!validBuildId(id) || deleting.has(id)) continue;
        try {
          const dir = await directory(id);
          let job;
          try {job = current(id) || await savedBuildJob(dir,id);}
          catch {job = {status:'unavailable'};}
          const locked = isBusy(id);
          if (locked) sizes.delete(id);
          const sizeBytes = sizes.get(id) ?? await bytes(dir);
          if (!locked && sizes.size<256) sizes.set(id,sizeBytes);
          builds.push({id, url:job.url || 'Incomplete build', status:job.status,
            quality:job.summary?.status || null, timing:timingSnapshot(job.timing), createdAt:job.createdAt || null,
            sizeBytes, canDelete:!locked, preview: `${previewOrigin}/${id}/`,
            hasPreview:await buildSubdirectory(dir,'project','output').then(output=>lstat(path.join(output,'index.html'))).then(s=>s.isFile()).catch(()=>false),
            hasDownload:job.status==='complete' && await lstat(path.join(dir, 'website.zip')).then(s=>s.isFile()).catch(()=>false)});
        } catch (error) {if(error.code!=='ENOENT' && error.statusCode!==400) throw error;}
      }
      const disk = await statfs(root);
      return {builds:builds.sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||'')), freeBytes:disk.bavail*disk.bsize};
    },
    async remove(id) {
      if (!validBuildId(id)) throw fail('Invalid build ID',400);
      if (isBusy(id)) throw fail('This build is active or queued. Wait until it finishes before deleting it.',409);
      deleting.add(id);
      try {const dir=await directory(id); await rm(dir,{recursive:true,force:false}); sizes.delete(id);}
      finally {deleting.delete(id);}
    },
  };
}
