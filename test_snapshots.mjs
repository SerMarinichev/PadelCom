// Снимок рейтинга должен сниматься при завершении турнира и не меняться потом.
import fs from "node:fs";
const B=process.env.BASE||"http://127.0.0.1:3100", BLOB=process.env.BLOB||"/tmp/mock-blob.json";
let cookie="";
async function call(p,o={}){const r=await fetch(B+p,{method:o.method||"GET",
  headers:{...(o.body?{"Content-Type":"application/json"}:{}),...(cookie?{Cookie:cookie}:{})},
  body:o.body?JSON.stringify(o.body):undefined});
  const sc=r.headers.get("set-cookie"); if(sc)cookie=sc.split(";")[0];
  let j=null; try{j=await r.json();}catch{} return {status:r.status,json:j};}
let fail=0; const ok=(l,c,d="")=>{if(c)console.log("  ok     "+l);else{fail++;console.log("  ПАДАЕТ "+l+(d?" — "+d:""));}};
const blob=()=>JSON.parse(fs.readFileSync(BLOB,"utf8"));

await call("/api/admin/login",{method:"POST",body:{password: process.env.ADMIN_PASSWORD || "adm"}});

// Тест создаёт турнир сам и не полагается на то, что в базе уже что-то лежит:
// иначе порядок запуска тестов решает, пройдёт он или упадёт.
const players=(await call("/api/data")).json.players||[];
const ids=players.slice(0,8).map(p=>p.id);
if(ids.length<4){ console.log("\nв базе меньше четырёх игроков — тест пропущен"); process.exit(0); }
const mk=await call("/api/mexicano",{method:"POST",body:{
  format:"americano", name:"Проверка снимков", date:"2026-11-30",
  pointsPerMatch:16, courts:Math.max(1,Math.floor(ids.length/4)), playerIds:ids }});
if(mk.status!==200||!mk.json||!mk.json.tournament){ console.log("\nне удалось создать турнир:",mk.status); process.exit(1); }
// Счёт нужен, чтобы в снимке были зачётные строки.
const fresh=mk.json.tournament;
await call(`/api/mexicano/${fresh.id}`,{method:"PUT",body:{...fresh,
  rounds:(fresh.rounds||[]).map(rd=>({...rd,matches:(rd.matches||[]).map(m=>({...m,score1:16,score2:11}))}))}});

const before=blob();
const t=(before.mexicanoTournaments||[]).find(x=>x.id===fresh.id);
console.log(`\nтурнир: ${t.name}, завершён: ${!!t.finished}, снимков до: ${(before.ratingSnapshots||[]).length}`);

// снимаем признак завершения, затем завершаем — чтобы поймать переход
await call(`/api/mexicano/${t.id}`,{method:"PUT",body:{...t,finished:false}});
ok("снимок не снят при открытии турнира",(blob().ratingSnapshots||[]).length===(before.ratingSnapshots||[]).length);

const r=await call(`/api/mexicano/${t.id}`,{method:"PUT",body:{...t,finished:true}});
ok("завершение прошло",r.status===200,`HTTP ${r.status}`);
const snaps=blob().ratingSnapshots||[];
ok("снимок появился",snaps.length===(before.ratingSnapshots||[]).length+1,`стало ${snaps.length}`);
const s=snaps[snaps.length-1];
ok("в снимке есть строки",!!(s&&s.rows&&s.rows.length),`строк ${s&&s.rows?s.rows.length:0}`);
ok("снимок привязан к турниру",s.tournamentId===t.id);
ok("в строке есть elo и консервативная оценка",s.rows[0].elo!=null&&s.rows[0].conservative!=null,JSON.stringify(s.rows[0]));
ok("время проставлено сервером",!!s.at&&!isNaN(new Date(s.at)));

// повторное завершение не плодит снимки
await call(`/api/mexicano/${t.id}`,{method:"PUT",body:{...t,finished:true}});
ok("повторное сохранение завершённого не добавляет снимок",(blob().ratingSnapshots||[]).length===snaps.length,
  `стало ${(blob().ratingSnapshots||[]).length}`);

// клиентское сохранение всей базы не стирает снимки
const data=(await call("/api/data")).json;
delete data.ratingSnapshots;                       // клиент это поле не присылает
const saveC=cookie; cookie=`padelcom_player=${process.env.PLAYER_COOKIE||""}`;
const pr=await call("/api/data",{method:"PUT",body:data});
cookie=saveC;
console.log(`  (сохранение от игрока: HTTP ${pr.status})`);
ok("снимки пережили клиентское сохранение",(blob().ratingSnapshots||[]).length===snaps.length,
  `стало ${(blob().ratingSnapshots||[]).length}`);

console.log(`\n${fail===0?"ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ":"ПРОВАЛЕНО: "+fail}`);
process.exit(fail?1:0);
