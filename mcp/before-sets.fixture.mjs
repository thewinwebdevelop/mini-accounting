// Opens the jobs that the version before the monthly sets left behind. See before-sets.make.mjs.
import {execFileSync} from "node:child_process";
import {mkdtemp,readFile,readdir,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

export const ROOT="/folder-of-the-test";
export async function openBefore() {
  const root=await mkdtemp(join(tmpdir(),"before-sets-"));
  execFileSync("tar",["-xzf",fileURLToPath(new URL("./fixtures/before-sets.tgz",import.meta.url)),"-C",root]);
  for(const e of await readdir(root,{recursive:true,withFileTypes:true})) if(e.isFile()&&e.name.endsWith(".json")) {
    const at=join(e.parentPath,e.name),text=await readFile(at,"utf8");
    if(text.includes(ROOT)) await writeFile(at,text.replaceAll(ROOT,root));
  }
  const {jobs,google}=JSON.parse(await readFile(join(root,"before.json"),"utf8"));
  return {root,jobs,google};
}
