// Google Drive and Sheets in memory, for tests. Nothing here reaches the real services.
import {createServer} from "node:http";
import {mkdir,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {createRequire} from "node:module";

const drive=createRequire(import.meta.url)("../forms/google-drive.logic.js");
const SHEET="application/vnd.google-apps.spreadsheet";
const column=letters=>[...letters].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1;
const letter=i=>i<26?String.fromCharCode(65+i):letter(Math.floor(i/26)-1)+letter(i%26);

// `saved` is what save() of an earlier run returned, so a test can go on with what is already there.
export async function fakeGoogle(t,saved) {
  const files=new Map(); // id -> {id,name,mimeType,parent,content,versions}
  const books=new Map(); // spreadsheet id -> [{sheetId,title,rows}]
  const sessions=new Map();
  const calls=[];
  let ids=saved?.ids||0;
  for(const f of saved?.files||[]) files.set(f.id,f);
  for(const [id,sheets] of saved?.books||[]) books.set(id,sheets);
  const state={fail:null}; // fail(method,path,body,query) -> true answers 503
  const publicFile=f=>({id:f.id,name:f.name,mimeType:f.mimeType,webViewLink:f.mimeType===SHEET?`https://docs.google.com/spreadsheets/d/${f.id}/edit`:`https://drive.example.test/${f.id}`});
  const add=({name,mimeType="application/octet-stream",parents:[parent]=["root"]})=>{
    const f={id:`file-${++ids}`,name,mimeType,parent,versions:0};
    files.set(f.id,f);
    if(mimeType===SHEET) books.set(f.id,[{sheetId:0,title:"Sheet1",rows:[]}]);
    return f;
  };
  const sheetAt=(book,range)=>{
    const m=range.match(/^'((?:[^']|'')+)'!([A-Z]+)(\d*):([A-Z]+)(\d*)$/);
    const sheet=m&&books.get(book)?.find(s=>s.title===m[1].replace(/''/g,"'"));
    if(!sheet) throw new Error(`Unable to parse range: ${range}`);
    return {sheet,from:column(m[2]),to:column(m[4]),first:m[3]?Number(m[3])-1:0,last:m[5]?Number(m[5])-1:Infinity};
  };
  // USER_ENTERED turns plain numbers into numbers, and a later read shows them without the zeros.
  const typed=v=>typeof v==="string"&&/^-?\d+(\.\d+)?$/.test(v)&&!/^0\d/.test(v)?Number(v):v;
  const put=({sheet,from,first},values,raw)=>values.forEach((row,i)=>{const at=sheet.rows[first+i]??=[];row.forEach((v,j)=>{at[from+j]=raw?v:typed(v)})});
  const trimmed=row=>{const r=Array.from(row||[],v=>v??"");while(r.length&&r.at(-1)==="") r.pop();return r};
  const handle=async(method,url,body,base)=>{
    const p=decodeURIComponent(url.pathname);
    let m;
    if(p==="/token") return {access_token:"test-token",expires_in:3600};
    if(p==="/drive/v3/files"&&method==="GET") {
      const q=url.searchParams.get("q");
      const [,parent]=q.match(/'((?:[^'\\]|\\.)*)' in parents/)||[];
      const [,name]=q.match(/name = '((?:[^'\\]|\\.)*)'/)||[];
      const type=q.match(/mimeType (!?=) '([^']+)'/);
      const plain=s=>s?.replace(/\\(.)/g,"$1");
      return {files:[...files.values()].filter(f=>(!parent||f.parent===plain(parent))&&(!name||f.name===plain(name))&&(!type||(f.mimeType===type[2])===(type[1]==="="))).map(publicFile)};
    }
    if(p==="/drive/v3/files") return publicFile(add(body));
    if((m=p.match(/^\/upload\/drive\/v3\/files(?:\/(.+))?$/))) {
      const id=`session-${++ids}`;
      sessions.set(id,{fileId:m[1],body});
      return {headers:{location:`${base}/upload-session/${id}`}};
    }
    if((m=p.match(/^\/upload-session\/(.+)$/))) {
      const {fileId,body:meta}=sessions.get(m[1]);
      const f=fileId?files.get(fileId):add(meta);
      f.content=body; f.versions++;
      return publicFile(f);
    }
    if((m=p.match(/^\/v4\/spreadsheets\/([^/:]+)$/))) return {sheets:books.get(m[1]).map(({sheetId,title})=>({properties:{sheetId,title}}))};
    if((m=p.match(/^\/v4\/spreadsheets\/([^/:]+):batchUpdate$/))) {
      const book=books.get(m[1]);
      const copy=structuredClone(book);
      for(const r of body.requests) {
        if(r.addSheet) {
          if(copy.some(s=>s.title===r.addSheet.properties.title)) throw new Error("A sheet with that name already exists");
          copy.push({sheetId:++ids,title:r.addSheet.properties.title,rows:[]});
        } else if(r.deleteDimension) {
          const {sheetId,startIndex,endIndex}=r.deleteDimension.range;
          copy.find(s=>s.sheetId===sheetId).rows.splice(startIndex,endIndex-startIndex);
        } else throw new Error("unknown request");
      }
      books.set(m[1],copy);
      return {};
    }
    if((m=p.match(/^\/v4\/spreadsheets\/([^/]+)\/values\/(.+?)(:append)?$/))) {
      const at=sheetAt(m[1],m[2]);
      if(method==="GET") {
        const rows=at.sheet.rows.slice(at.first,at.last+1).map(r=>trimmed((r||[]).slice(at.from,at.to+1)));
        while(rows.length&&!rows.at(-1).length) rows.pop();
        const shown=url.searchParams.get("valueRenderOption")==="UNFORMATTED_VALUE";
        return {values:rows.map(r=>shown?r:r.map(String))};
      }
      const raw=url.searchParams.get("valueInputOption")==="RAW";
      if(m[3]) at.first=at.sheet.rows.length;
      put(at,body.values,raw);
      return {updates:{updatedRange:`'${at.sheet.title}'!A${at.first+1}:${letter(at.to)}${at.first+body.values.length}`}};
    }
    throw new Error(`unknown ${method} ${p}`);
  };
  const server=createServer(async(request,response)=>{
    const chunks=[];
    try{for await(const c of request) chunks.push(c)}catch{return} // an upload that breaks off stores nothing
    const buffer=Buffer.concat(chunks);
    const url=new URL(request.url,base);
    let body=buffer;
    if(!url.pathname.startsWith("/upload-session/")) try{body=JSON.parse(buffer)}catch{body=undefined}
    const send=(status,data,headers={})=>{response.writeHead(status,{"content-type":"application/json",...headers});response.end(JSON.stringify(data))};
    const path=decodeURIComponent(url.pathname);
    calls.push({method:request.method,path});
    if(state.fail?.(request.method,path,body,url.searchParams.get("q")||"")) return send(503,{error:{message:"fake outage"}});
    try {
      const {headers,...data}=await handle(request.method,url,body,`http://${request.headers.host}`);
      send(200,data,headers);
    } catch(error) { send(400,{error:{message:error.message}}) }
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}));
  const pathOf=f=>f?[pathOf(files.get(f.parent)),f.name].filter(Boolean).join("/"):"";
  const at=path=>[...files.values()].find(f=>pathOf(f).endsWith(path));
  return {base,state,calls,
    // What a person can do in Drive: put a file in another folder, or delete it.
    move(path,folder){at(path).parent=at(folder).id},
    remove(path){files.delete(at(path).id)},
    folders:()=>[...files.values()].filter(f=>f.mimeType==="application/vnd.google-apps.folder").map(pathOf),
    env:{GOOGLE_API_BASE_URL:base,GOOGLE_SHEETS_API_BASE_URL:base,GOOGLE_OAUTH_TOKEN_URL:`${base}/token`},
    // The app asks for its own credentials, so the folder gets made-up ones.
    async connect(root) {
      await drive.saveGoogleDriveConfig({rootDir:root,clientId:"test",clientSecret:"test"});
      await mkdir(join(root,"config"),{recursive:true});
      await writeFile(join(root,"config","google-drive-token.json"),JSON.stringify({access_token:"test-token",refresh_token:"test",expiresAt:Date.now()+864e5}));
    },
    // The names and places of the files are enough; what was in them stays out.
    save:()=>({ids,files:[...files.values()].map(f=>({...f,...(f.content&&{content:"saved earlier"})})),books:[...books]}),
    sheets:()=>Object.fromEntries([...books.values()].flat().filter(s=>s.title!=="Sheet1").map(s=>[s.title,s.rows.map(trimmed)])),
    files:()=>[...files.values()].filter(f=>f.content).map(f=>({path:pathOf(f),content:f.content,versions:f.versions}))};
}
