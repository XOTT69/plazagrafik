// Only verified DTEK daily "fact" schedules from XOTT69/dtek.
// Never parse/repost Telegram posts: this prevents loops on manual posts.
export const SOURCE_URL =
  'https://raw.githubusercontent.com/XOTT69/dtek/main/state/publications.json';
const TIME_ZONE='Europe/Kyiv';
const WEEKDAYS=['Неділя','Понеділок','Вівторок','Середа','Четвер',"П'ятниця",'Субота'];

export function kyivDate(now=new Date()) {
  const parts=new Intl.DateTimeFormat('en-GB',{
    timeZone:TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit'
  }).formatToParts(now);
  const p=k=>parts.find(x=>x.type===k)?.value;
  return p('year')+'-'+p('month')+'-'+p('day');
}
export function nextDate(date) {
  const [y,m,d]=date.split('-').map(Number);
  return new Date(Date.UTC(y,m-1,d+1,12)).toISOString().slice(0,10);
}
function hhmm(minutes) {
  return String(Math.floor(minutes/60)).padStart(2,'0')+':'+
    String(minutes%60).padStart(2,'0');
}
export function validatedPeriods(rows) {
  if(!Array.isArray(rows)) return null;
  let endOfPrevious=0;
  const result=[];
  for(const row of rows) {
    if(!Array.isArray(row)||row.length!==2) return null;
    const [start,end]=row;
    if(!Number.isInteger(start)||!Number.isInteger(end)||
      start<endOfPrevious||start<0||end>1440||end<=start||
      start%30!==0||end%30!==0) return null;
    result.push([start,end]);
    endOfPrevious=end;
  }
  return result;
}
function safe(value) {
  return String(value??'').replace(/&/g,'&amp;')
    .replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
export function humanDate(date) {
  const [y,m,d]=date.split('-').map(Number);
  const weekday=new Date(Date.UTC(y,m-1,d,12)).getUTCDay();
  return WEEKDAYS[weekday]+', '+String(d).padStart(2,'0')+'.'+
    String(m).padStart(2,'0')+'.'+y;
}
export function confirmedPlazaPeriods(state,date,group='6.2') {
  const daily=state?.confirmedSchedules?.[date];
  // The source only persists complete confirmed 12-group "fact" days.
  // Require the whole day to be present, not just a scraped 6.2 guess.
  if(!daily || Object.keys(daily).length!==12 ||
    !Array.from({length:6},(_,i)=>i+1).every(n=>Object.hasOwn(daily,n+'.1')&&Object.hasOwn(daily,n+'.2'))) return null;
  return validatedPeriods(daily[group]);
}
export function emergencyWarning(status) {
  if(!status?.active) return '';
  const districts=Array.isArray(status.districts) ?
    status.districts.map(d=>safe(d)+' район').join(', ') : '';
  const location=districts || 'Київська область (територію не уточнено)';
  return '\n\n⚠️ <b>Увага!</b> '+
    (status.kind==='екстрені'?'Екстрені':'Аварійні')+
    ' відключення: '+location+'. '+
    (status.kind==='екстрені'?
      'Погодинний графік на зазначених територіях не діє.':
      'Можливі відключення поза графіком.');
}
function outageDuration(minutes) {
  const hours=Math.floor(minutes/60),remainder=minutes%60;
  return [hours?hours+' год':'',remainder?remainder+' хв':''].filter(Boolean).join(' ')||'0 хв';
}

function intervalLine(start,end) {
  return `❌ ${hhmm(start)}–${hhmm(end)} (${((end-start)/60).toFixed(1)} год)`;
}

// Add durations to the last combined post without changing its original
// heading, date, or line-change notice.
export function addPlazaIntervalDurations(text) {
  return text.replace(/^❌ (\d{2}):(\d{2})–(\d{2}):(\d{2})$/gmu,
    (_,sh,sm,eh,em)=>intervalLine(Number(sh)*60+Number(sm),Number(eh)*60+Number(em)));
}

function lineBlock(label,periods) {
  const lines=['<b>'+label+'</b>'];
  if(periods===null)return [...lines,'⏳ Підтверджений графік ще очікується.'];
  if(!periods.length)lines.push('✅ За графіком відключень немає.');
  for(const [start,end] of periods)lines.push(intervalLine(start,end));
  const total=periods.reduce((minutes,[start,end])=>minutes+end-start,0);
  return [...lines,'⚫ <b>Без світла: '+outageDuration(total)+'</b>'];
}

export function formatPlazaSchedule(date,periods,{today,updated=false,line1Periods=null,changed=null}={}) {
  const tomorrow=today && date===nextDate(today);
  const heading=(updated?'Оновлений графік':'Графік')+
    ' відключень'+(tomorrow?' на завтра':'')+' · Покровська, 30Б';
  const icon=updated?'🔄':tomorrow?'📅':'💡';
  const lines=[icon+' <b>'+heading+'</b>','📆 <b>'+humanDate(date)+'</b>'];
  if(changed==='line1')lines.push('🔄 Змінилася лінія 1 (2.2).');
  if(changed==='line2')lines.push('🔄 Змінилася лінія 2 (6.2).');
  lines.push('',...lineBlock('Лінія 1 · група 2.2',line1Periods),
    '',...lineBlock('Лінія 2 · група 6.2',periods),
    '', 'ℹ️ Під час екстрених відключень погодинний графік може не діяти.');
  return lines.join('\n');
}

export function choosePosts(state,now=new Date()) {
  const today=kyivDate(now);
  return [today,nextDate(today)].flatMap(date=>{
    const periods=confirmedPlazaPeriods(state,date);
    const line1Periods=confirmedPlazaPeriods(state,date,'2.2');
    if(periods===null||line1Periods===null)return [];
    return [{date,periods,line1Periods,text:formatPlazaSchedule(date,periods,{today,line1Periods})}];
  });
}

/** Date and both sets of confirmed hours control posting. A missing second
 * argument for line 1 keeps the old line 2 key compatible with manual holds. */
export function scheduleFingerprint(date,periods,line1Periods) {
  const normalized=validatedPeriods(periods);
  const line1=Array.isArray(line1Periods)?validatedPeriods(line1Periods):line1Periods;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||normalized===null||
    (line1Periods!=null&&(!Array.isArray(line1Periods)||line1===null)))
    throw new Error('Invalid confirmed schedule for fingerprint');
  return JSON.stringify({date,periods:normalized,line1Periods:line1});
}

export function scheduleFromFingerprint(value) {
  try {
    const parsed=JSON.parse(value);
    const periods=validatedPeriods(parsed?.periods);
    return periods===null?null:{periods,line1Periods:validatedPeriods(parsed.line1Periods)};
  } catch {return null;}
}

/** Helps existing deployments migrate from text-based, edited message state. */
export function scheduleFingerprintFromText(date,text) {
  if(typeof text!=='string')return null;
  const matches=[...text.matchAll(/❌\s*з\s*(\d{2}):(\d{2})\s*до\s*(\d{2}):(\d{2})/gu)];
  if(!matches.length) {
    if(!/відключень\s+немає/iu.test(text))return null;
    return scheduleFingerprint(date,[]);
  }
  const periods=matches.map(m=>[
    Number(m[1])*60+Number(m[2]),
    Number(m[3])*60+Number(m[4])
  ]);
  if(validatedPeriods(periods)===null)return null;
  return scheduleFingerprint(date,periods);
}
