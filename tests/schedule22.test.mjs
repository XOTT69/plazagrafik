import test from 'node:test';
import assert from 'node:assert/strict';
import {confirmedPlazaPeriods,choosePosts,formatPlazaSchedule,kyivDate,validatedPeriods,emergencyWarning,SOURCE_URL,scheduleFingerprint,scheduleFingerprintFromText} from '../src/schedule22.js';
import {Group22Publisher,checkDtekAndPublish,handleTelegramWebhook} from '../src/index.js';
import {parseForwardedPlazaSchedule} from '../src/manual-forward.js';

const DATE='2026-10-17';
const GROUPS=Array.from({length:6},(_,i)=>[String(i+1)+'.1',String(i+1)+'.2']).flat();
const feed=(intervals=[[0,60],[900,1140]])=>({
  confirmedSchedules:{[DATE]:Object.fromEntries(GROUPS.map(g=>[g,g==='6.2'?intervals:[]]))},
  emergency:{status:{active:true,kind:'екстрені',scope:'districts',districts:['Бучанський']}}
});
const storage=()=>{
  const data=new Map();
  return {get:k=>Promise.resolve(data.get(k)),put:(k,v)=>{data.set(k,v);return Promise.resolve();},
    delete:k=>{data.delete(k);return Promise.resolve();},data};
};
function reply(body,status=200) {
  return new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
}

test('uses confirmed subgroup 6.2 and never parses incomplete/preset posts',()=>{
  const data=feed();
  data.confirmedSchedules[DATE]['2.2']=[[360,540]];
  assert.deepEqual(confirmedPlazaPeriods(data,DATE),[[0,60],[900,1140]]);
  delete data.confirmedSchedules[DATE]['3.1'];
  assert.equal(confirmedPlazaPeriods(data,DATE),null);
  assert.equal(confirmedPlazaPeriods({preset:{data:{}}},DATE),null);
});
test('validates half-hour endpoints and refuses overlaps',()=>{
  assert.deepEqual(validatedPeriods([[570,690],[900,1440]]),[[570,690],[900,1440]]);
  assert.equal(validatedPeriods([[11,690]]),null);
  assert.equal(validatedPeriods([[900,800]]),null);
  assert.equal(validatedPeriods([[0,60],[30,90]]),null);
});
test('formats Telegram-compatible two-line schedule and emergency caveat',()=>{
  const text=formatPlazaSchedule(DATE,[[0,60],[900,1140]],{
    today:DATE,line1Periods:[[180,210]],emergency:feed().emergency.status
  });
  assert.match(text,/Лінія 1 · група 2\.2<\/b>\n❌ 03:00–03:30 \(0\.5 год\)\n⚫ <b>Без світла: 30 хв/);
  assert.match(text,/Лінія 2 · група 6\.2<\/b>\n❌ 00:00–01:00 \(1\.0 год\)\n❌ 15:00–19:00 \(4\.0 год\)\n⚫ <b>Без світла: 5 год/);
  assert.match(text,/Під час екстрених відключень/);
  assert.doesNotMatch(text,/Бучанський район/);
  assert.doesNotMatch(text,/Підгрупа 1\.2/);
  assert.match(emergencyWarning({active:true,kind:'аварійні',districts:[]}),/поза графіком/);
});
test('timezone selects today and tomorrow only for confirmed days',()=>{
  const now=new Date('2026-10-16T22:20:00Z');
  assert.equal(kyivDate(now),'2026-10-17');
  const posts=choosePosts(feed(),now);
  assert.equal(posts.length,1);
  assert.equal(posts[0].date,DATE);
  assert.match(posts[0].text,/Графік відключень/);
  assert.deepEqual(posts[0].periods,[[0,60],[900,1140]]);
  assert.deepEqual(posts[0].line1Periods,[]);
  const malformed=feed();
  malformed.confirmedSchedules[DATE]['2.2']=[[0,17]];
  assert.deepEqual(choosePosts(malformed,now),[]);
  assert.match(SOURCE_URL,/XOTT69\/dtek/);
});
test('private webhook without Telegram shared secret is rejected',async()=>{
  const {default:worker}=await import('../src/index.js');
  const request=new Request('https://example.workers.dev/telegram',{
    method:'POST',body:JSON.stringify({message:{chat:{type:'private',id:1},from:{id:1},text:'bad'}})
  });
  assert.equal((await worker.fetch(request,{BOT_TOKEN:'x',CHANNEL_ID:'y'})).status,403);
});
test('signed channel posts never trigger re-publication loops',async()=>{
  const {default:worker}=await import('../src/index.js');
  const request=new Request('https://example.workers.dev/telegram',{
    method:'POST',
    headers:{'X-Telegram-Bot-Api-Secret-Token':'secret'},
    body:JSON.stringify({channel_post:{text:'💡 Графік 6.2'}})
  });
  assert.equal((await worker.fetch(request,{WEBHOOK_SECRET:'secret',BOT_TOKEN:'x',CHANNEL_ID:'y'})).status,200);
});
test('new post on a real 6.2 change; identical data or text-only changes do nothing',async()=>{
  const calls=[];
  let index=85;
  const testFetch=async(url,request)=>{
    const method=String(url).split('/').pop(),payload=JSON.parse(request.body);
    calls.push([method,payload]);
    assert.equal(method,'sendMessage');
    return reply({ok:true,result:{message_id:index++}});
  };
  const state={storage:storage()};
  // A legacy 2.2 entry with identical hours or a pending attempt cannot suppress the first 6.2 post.
  const legacy={messageId:80,fingerprint:scheduleFingerprint(DATE,[[0,60]]),pending:{startedAt:new Date().toISOString()}};
  await state.storage.put('date:'+DATE,legacy);
  const object=new Group22Publisher(state,{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',TEST_FETCH:testFetch
  });
  const post=async (periods,text,line1Periods=[])=>{
    const response=await object.fetch(new Request('https://state.internal/publish',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({date:DATE,periods,line1Periods,text})
    }));
    return response.json();
  };
  const a=[[0,60]], b=[[0,120]];
  const original=formatPlazaSchedule(DATE,a,{today:DATE});
  const revised=formatPlazaSchedule(DATE,b,{today:DATE});
  assert.equal((await post(a,original)).messageId,85);
  assert.equal((await post(a,original+'  ')).status,'unchanged');
  assert.equal((await post(b,revised)).messageId,86);
  assert.equal((await post(b,revised)).status,'unchanged');
  assert.match(calls[1][1].text,/Змінилася лінія 2 \(6\.2\)/);
  assert.equal((await post(b,revised,[[360,540]])).messageId,87);
  assert.equal((await post(b,revised,[[360,540]])).status,'unchanged');
  assert.match(calls[2][1].text,/Змінилася лінія 1 \(2\.2\)/);
  assert.match(calls[2][1].text,/❌ 06:00–09:00/);
  assert.match(calls[2][1].text,/❌ 00:00–02:00/);
  assert.deepEqual(calls.map(x=>x[0]),['sendMessage','sendMessage','sendMessage']);
  assert.equal(state.storage.data.get('date:6.2:'+DATE).revision,3);
  assert.deepEqual(state.storage.data.get('date:'+DATE),legacy);
  assert.match(calls[0][1].text,/Лінія 2/);
});

test('legacy single-line post is followed by exactly one combined timetable',async()=>{
  let calls=0;
  const data=storage(), periods=[[0,60]];
  await data.put('date:6.2:'+DATE,{
    status:'published',messageId:99,text:'Підгрупа 6.2 відключення:\n❌з 00:00 до 01:00'
  });
  const object=new Group22Publisher({storage:data},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>{calls++;return reply({ok:true,result:{message_id:15}});}
  });
  const publish=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date:DATE,periods,line1Periods:[]})
  }));
  assert.equal((await (await publish()).json()).status,'published');
  assert.equal((await (await publish()).json()).status,'unchanged');
  assert.equal(calls,1);
  assert.equal(data.data.get('date:6.2:'+DATE).fingerprint,scheduleFingerprint(DATE,periods,[]));
  assert.equal(scheduleFingerprintFromText(DATE,'❌з 00:00 до 01:00'),scheduleFingerprint(DATE,periods));
});

test('parallel cron calls do not send duplicates',async()=>{
  let sends=0;
  const object=new Group22Publisher({storage:storage()},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>{sends++;return reply({ok:true,result:{message_id:4}});}
  });
  const message=formatPlazaSchedule(DATE,[[0,60]],{today:DATE});
  const send=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date:DATE,periods:[[0,60]],line1Periods:[],text:message})
  }));
  const results=await Promise.all([send(),send(),send()]);
  assert.equal(sends,1);
  assert.deepEqual((await Promise.all(results.map(r=>r.json()))).map(r=>r.status),
    ['published','unchanged','unchanged']);
});
test('network failure leaves pending state rather than risking a duplicate',async()=>{
  let called=0;
  const object=new Group22Publisher({storage:storage()},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>{called++;throw new Error('timeout');}
  });
  const text=formatPlazaSchedule(DATE,[[0,60]],{today:DATE});
  const send=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date:DATE,periods:[[0,60]],line1Periods:[],text})
  }));
  assert.equal((await (await send()).json()).status,'error');
  assert.equal((await (await send()).json()).status,'pending');
  assert.equal(called,1);
});
test('definite Telegram 403 is retried on a later run after permissions fixed',async()=>{
  let called=0;
  const object=new Group22Publisher({storage:storage()},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>++called===1?
      reply({ok:false,description:'Forbidden'},403):reply({ok:true,result:{message_id:23}})
  });
  const text=formatPlazaSchedule(DATE,[[0,60]],{today:DATE});
  const send=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date:DATE,periods:[[0,60]],line1Periods:[],text})
  }));
  assert.equal((await (await send()).json()).status,'error');
  assert.equal((await (await send()).json()).status,'published');
  assert.equal(called,2);
});
test('cron reads confirmed feed and passes it to persistent publisher',async()=>{
  const posted=[],diagnostics=[];
  const env={SCHEDULE_STATE:{
    idFromName:()=>1,get:()=>({
      fetch:async(url,opts)=>{
        const value=JSON.parse(opts.body);
        if(url.endsWith('/cron-result')){
          diagnostics.push(value);
          return reply({status:'recorded'});
        }
        posted.push(value);
        return reply({status:'published'});
      }
    })
  }};
  const result=await checkDtekAndPublish(env,{
    now:new Date('2026-10-16T22:20:00Z'),
    fetchFn:async()=>reply(feed())
  });
  assert.equal(posted.length,1,'exactly one confirmed day passed to publisher');
  assert.equal(result[0].status,'published');
  assert.equal(posted[0].date,DATE);
  assert.equal(diagnostics.length,1,'Cron result is recorded separately');
  assert.equal(diagnostics[0].status,'ok');
  assert.deepEqual(diagnostics[0].results,[
    {date:DATE,status:'published'},
    {date:'2026-10-18',status:'no-confirmed-fact'}
  ]);
});


test('admin can forward a real dated 12-group message; parses only 6.2',()=>{
  const text=[
    '💡Оновлений графік відключень на сьогодні.',
    '📆Субота, 17.10.2026',
    '💡Підгрупа 1.2 відключення:',
    '❌з 06:00 до 08:30 (2.5 год)',
    '⚫ Разом без світла: 2.5 год',
    '💡Підгрупа 6.2 відключення:',
    '❌з 00:00 до 01:00 (1.0 год)',
    '❌з 15:00 до 19:00 (4.0 год)',
    '⚫ Разом без світла: 5.0 год',
    '💡Підгрупа 3.1 відключення:',
    '❌з 05:00 до 07:00'
  ].join('\n');
  const post=parseForwardedPlazaSchedule(text,new Date('2026-10-17T07:00:00Z'));
  assert.equal(post.date,DATE);
  assert.deepEqual(post.periods,[[0,60],[900,1140]]);
  assert.match(post.text,/Лінія 2 · група 6\.2/);
  assert.doesNotMatch(post.text,/06:00 до 08:30/);
  assert.equal(post.source,'manual');
});
test('manual forward parser ignores stale, undated, overlapping or irrelevant messages',()=>{
  const now=new Date('2026-10-17T08:00:00Z');
  const message=(date,body)=>[
    '📆'+date, '💡Підгрупа 6.2 відключення:',...body
  ].join('\n');
  assert.equal(parseForwardedPlazaSchedule(message('16.10.2026',['❌з 03:00 до 05:00']),now),null);
  assert.equal(parseForwardedPlazaSchedule(message('31.06.2026',['❌з 03:00 до 05:00']),now),null);
  assert.equal(parseForwardedPlazaSchedule('Підгрупа 6.2 відключення:\n❌з 03:00 до 05:00',now),null);
  assert.equal(parseForwardedPlazaSchedule(message('17.10.2026',[
    '❌з 03:00 до 05:00','❌з 04:30 до 06:30'
  ]),now),null);
  assert.equal(parseForwardedPlazaSchedule('📆17.10.2026\nЗмінено підгрупи: 6.2',now),null);
  assert.equal(parseForwardedPlazaSchedule('📆17.10.2026\nПідгрупа 2.2 відключення:\n❌з 03:00 до 05:00',now),null);
  const empty=parseForwardedPlazaSchedule(
    message('17.10.2026',['✅ Відключень за графіком немає.']),now);
  assert.deepEqual(empty.periods,[]);
});
test('only signed private messages from admin can submit manual schedule',async()=>{
  const posts=[],replies=[];
  const env={
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',WEBHOOK_SECRET:'safe-telegram',
    ADMIN_TELEGRAM_ID:'100',
    SCHEDULE_STATE:{idFromName:()=>1,get:()=>({
      fetch:async(_url,options)=>{
        posts.push(JSON.parse(options.body));
        return reply({status:'published',messageId:55});
      }
    })},
    TEST_FETCH:async(_url,options)=>{
      replies.push(JSON.parse(options.body));
      return reply({ok:true,result:{message_id:999}});
    }
  };
  const payload=id=>new Request('https://plazagrafik.workers.dev/telegram',{
    method:'POST',
    headers:{'X-Telegram-Bot-Api-Secret-Token':'safe-telegram'},
    body:JSON.stringify({message:{
      chat:{id,type:'private'},from:{id},
      text:'📆Субота, 17.10.2026\nПідгрупа 6.2 відключення:\n❌з 15:00 до 19:00'
    }})
  });
  const now=new Date('2026-10-17T07:00:00Z');
  assert.equal((await handleTelegramWebhook(payload(101),env,{now})).status,200);
  assert.equal(posts.length,0);
  assert.equal((await handleTelegramWebhook(payload(100),env,{now})).status,200);
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0].periods,[[900,1140]]);
  assert.equal(replies[0].chat_id,'100');
  assert.match(replies[0].text,/Опублікував/);
  const unsigned=new Request('https://plazagrafik.workers.dev/telegram',{
    method:'POST',body:JSON.stringify({message:{chat:{type:'private',id:100},from:{id:100}}})
  });
  assert.equal((await handleTelegramWebhook(unsigned,env,{now})).status,403);
});

test('manual early update does not bounce back to cached older automatic schedule',async()=>{
  const calls=[],store=storage();
  let messageId=51;
  const botFetch=async(_url,opts)=>{
    calls.push(JSON.parse(opts.body));
    return reply({ok:true,result:{message_id:messageId++}});
  };
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',TEST_FETCH:botFetch
  });
  const publish=async(periods,source)=>{
    const res=await object.fetch(new Request('https://state.internal/publish',{
      method:'POST',body:JSON.stringify({
        date:DATE,periods,line1Periods:[],source,text:formatPlazaSchedule(DATE,periods,{today:DATE})
      })
    }));
    return (await res.json()).status;
  };
  const old=[[0,60]],forwarded=[[0,90]],newer=[[0,120]];
  assert.equal(await publish(old,'auto'),'published');
  assert.equal(await publish(forwarded,'manual'),'published');
  assert.equal(await publish(old,'auto'),'awaiting-source-sync');
  assert.equal(calls.length,2);
  assert.equal(await publish(forwarded,'auto'),'unchanged');
  assert.equal(await publish(newer,'auto'),'published');
  assert.equal(calls.length,3);
});

test('manual first, unknown old auto snapshot never triggers a wrong duplicate',async()=>{
  const store=storage();
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>reply({ok:true,result:{message_id:51}})
  });
  const p=async(periods,source)=>{
    const res=await object.fetch(new Request('https://state.internal/publish',{
      method:'POST',body:JSON.stringify({date:DATE,periods,line1Periods:[],source,
        text:formatPlazaSchedule(DATE,periods,{today:DATE})})
    }));
    return (await res.json()).status;
  };
  assert.equal(await p([[0,120]],'manual'),'published');
  assert.equal(await p([[0,60]],'auto'),'published'); // line 1 is now confirmed
  assert.equal(await p([[0,60]],'auto'),'awaiting-source-sync');
  assert.equal(await p([[0,120]],'auto'),'unchanged');
});

test('formats distinct initial/updated headlines for today and tomorrow',()=>{
  const today='2026-10-17',tomorrow='2026-10-18';
  const periods=[[900,1140]];
  const header=(date,updated)=>formatPlazaSchedule(date,periods,{today,updated}).split('\n')[0];
  assert.equal(header(today,false),'💡 <b>Графік відключень · Покровська, 30Б</b>');
  assert.equal(header(today,true),'🔄 <b>Оновлений графік відключень · Покровська, 30Б</b>');
  assert.equal(header(tomorrow,false),'📅 <b>Графік відключень на завтра · Покровська, 30Б</b>');
  assert.equal(header(tomorrow,true),'🔄 <b>Оновлений графік відключень на завтра · Покровська, 30Б</b>');
  assert.match(formatPlazaSchedule(tomorrow,periods,{today}),/Неділя, 18\.10\.2026/);
});

test('today: first schedule, later change and unchanged hours get the correct title with no duplicates',async()=>{
  const calls=[],store=storage(),today='2026-10-17';
  let id=100;
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'@plazakvartal_svitlo',
    TEST_FETCH:async(_url,opts)=>{
      calls.push(JSON.parse(opts.body));
      return reply({ok:true,result:{message_id:id++}});
    }
  },()=>new Date('2026-10-17T08:00:00Z'));
  const post=async (periods,source='auto')=>{
    const resp=await object.fetch(new Request('https://state.internal/publish',{
      method:'POST',body:JSON.stringify({
        date:today,periods,line1Periods:[],source,
        text:formatPlazaSchedule(today,periods,{today})
      })
    }));
    return (await resp.json()).status;
  };
  const a=[[0,60],[900,1140]],b=[[0,60],[900,1200]];
  assert.equal(await post(a),'published');
  assert.match(calls[0].text,/^💡 <b>Графік відключень · Покровська, 30Б<\/b>/);
  assert.equal(await post(a),'unchanged');
  assert.equal(await post(b),'published');
  assert.match(calls[1].text,/^🔄 <b>Оновлений графік відключень · Покровська, 30Б<\/b>/);
  assert.equal(await post(b),'unchanged');
  assert.equal(await post(b,'manual'),'unchanged');
  assert.equal(calls.length,2);
  assert.equal(store.data.get('date:6.2:'+today).revision,2);
});

test('tomorrow: revisions say tomorrow; day rollover alone never reposts',async()=>{
  const date='2026-10-18',calls=[],store=storage();
  let now=new Date('2026-10-17T18:00:00Z'),id=200;
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'@plazakvartal_svitlo',
    TEST_FETCH:async(_url,opts)=>{
      calls.push(JSON.parse(opts.body));
      return reply({ok:true,result:{message_id:id++}});
    }
  },()=>now);
  const post=async (periods,source='auto')=>{
    const resp=await object.fetch(new Request('https://state.internal/publish',{
      method:'POST',body:JSON.stringify({
        date,periods,line1Periods:[],source,text:formatPlazaSchedule(date,periods,{today:'2026-10-17'})
      })
    }));
    return (await resp.json()).status;
  };
  const a=[[360,510]],b=[[360,540]],c=[[390,540]];
  assert.equal(await post(a),'published');
  assert.match(calls[0].text,/^📅 <b>Графік відключень на завтра · Покровська, 30Б<\/b>/);
  assert.equal(await post(a),'unchanged');
  assert.equal(await post(b),'published');
  assert.match(calls[1].text,/^🔄 <b>Оновлений графік відключень на завтра · Покровська, 30Б<\/b>/);
  assert.equal(await post(b,'manual'),'unchanged');
  // 22:30 UTC is 01:30 the next day in Kyiv.
  now=new Date('2026-10-17T22:30:00Z');
  assert.equal(await post(b),'unchanged');
  assert.equal(calls.length,2);
  assert.equal(await post(c),'published');
  assert.match(calls[2].text,/^🔄 <b>Оновлений графік відключень · Покровська, 30Б<\/b>/);
  assert.doesNotMatch(calls[2].text,/на завтра/);
  assert.equal(await post(c),'unchanged');
  assert.equal(calls.length,3);
});

test('a pre-existing published message counts as a revision and does not repost unchanged',async()=>{
  const store=storage(),texts=[];
  const old=[[0,60]],revised=[[0,90]];
  await store.put('date:6.2:'+DATE,{
    status:'published',messageId:80,revision:1,
    fingerprint:scheduleFingerprint(DATE,old,[]),
    text:formatPlazaSchedule(DATE,old,{today:DATE})
  });
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async(_url,opts)=>{
      texts.push(JSON.parse(opts.body).text);
      return reply({ok:true,result:{message_id:81}});
    }
  },()=>new Date('2026-10-17T08:00:00Z'));
  const post=async(periods)=>{
    const res=await object.fetch(new Request('https://state.internal/publish',{
      method:'POST',body:JSON.stringify({
        date:DATE,periods,line1Periods:[],text:formatPlazaSchedule(DATE,periods,{today:DATE})
      })
    }));
    return (await res.json()).status;
  };
  assert.equal(await post(old),'unchanged');
  assert.equal(await post(revised),'published');
  assert.match(texts[0],/^🔄 <b>Оновлений графік відключень · Покровська, 30Б<\/b>/);
  assert.equal(texts.length,1);
});


test('private admin /status62 diagnoses tomorrow without posting duplicate Telegram messages',async()=>{
  const date='2026-10-22';
  const groups=Object.fromEntries(GROUPS.map(g=>[g,g==='6.2'?[[630,870],[1260,1320]]:[]]));
  const feedData={confirmedSchedules:{[date]:groups}};
  const t=new Date('2026-10-21T17:55:00Z');
  const botMessages=[],published=[];
  const env={
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',WEBHOOK_SECRET:'signed-only',
    ADMIN_TELEGRAM_ID:'100',
    SCHEDULE_STATE:{idFromName:()=>1,get:()=>({
      fetch:async(url,opts)=>{
        const input=JSON.parse(opts.body);
        if(url.endsWith('/status'))return reply({
          status:'not-published',date:input.date,
          messageId:null,publishedAt:null
        });
        published.push(input);return reply({status:'published',messageId:71});
      }
    })},
    TEST_SOURCE_FETCH:async()=>reply(feedData),
    TEST_FETCH:async(_url,opts)=>{
      botMessages.push(JSON.parse(opts.body));
      return reply({ok:true,result:{message_id:90}});
    }
  };
  const msg=(value,id=100)=>new Request('https://example.workers.dev/telegram',{
    method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'signed-only'},
    body:JSON.stringify({message:{
      chat:{type:'private',id},from:{id},text:value
    }})
  });
  assert.equal((await handleTelegramWebhook(msg('/status62'),env,{now:t})).status,200);
  assert.equal(published.length,0);
  assert.equal(botMessages.length,1);
  assert.match(botMessages[0].text,/Автографік 2\.2 і 6\.2/);
  assert.match(botMessages[0].text,/10:30–14:30/);
  assert.match(botMessages[0].text,/21:00–22:00/);
  assert.match(botMessages[0].text,/ще не опубліковано/);
  assert.equal((await handleTelegramWebhook(msg('/status62',101),env,{now:t})).status,200);
  assert.equal(botMessages.length,1,'not an admin: no diagnostic access');
  assert.equal((await handleTelegramWebhook(msg('/sync62'),env,{now:t})).status,200);
  assert.equal(published.length,1,'sync submits tomorrow only once to the dedup publisher');
  assert.equal(published[0].date,date);
  assert.equal(published[0].source,'auto');
  assert.match(botMessages[1].text,/Надіслано допис №71/);
});

test('admin /sync62 respects already pending Telegram sends and never retries blindly',async()=>{
  const date='2026-10-22',now=new Date('2026-10-21T17:55:00Z');
  const full=Object.fromEntries(GROUPS.map(g=>[g,g==='6.2'?[[630,870]]:[]]));
  const calls=[],botMessages=[];
  const env={
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',WEBHOOK_SECRET:'signed-only',
    ADMIN_TELEGRAM_ID:'100',
    SCHEDULE_STATE:{idFromName:()=>1,get:()=>({
      fetch:async(url,opts)=>{
        calls.push(url);
        if(url.endsWith('/status'))return reply({status:'pending',startedAt:'2026-10-21T17:00:00Z'});
        return reply({status:'pending',reason:'delivery outcome unknown'});
      }
    })},
    TEST_SOURCE_FETCH:async()=>reply({confirmedSchedules:{[date]:full}}),
    TEST_FETCH:async(_url,opts)=>{
      botMessages.push(JSON.parse(opts.body));
      return reply({ok:true,result:{message_id:13}});
    }
  };
  const req=new Request('https://example.workers.dev/telegram',{
    method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'signed-only'},
    body:JSON.stringify({message:{chat:{type:'private',id:100},
      from:{id:100},text:'/sync62'}})
  });
  assert.equal((await handleTelegramWebhook(req,env,{now})).status,200);
  assert.equal(calls.filter(x=>x.endsWith('/publish')).length,1);
  assert.match(botMessages[0].text,/Потрібна перевірка у групі/);
  assert.match(botMessages[0].text,/автоматичний повтор заблоковано/);
  const statusRequest=new Request('https://example.workers.dev/telegram',{
    method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'signed-only'},
    body:JSON.stringify({message:{chat:{type:'private',id:100},
      from:{id:100},text:'/status62'}})
  });
  assert.equal((await handleTelegramWebhook(statusRequest,env,{now})).status,200);
  assert.match(botMessages[1].text,/\/recover62 2026-10-22/);
});

test('pending recovery matches the attempt and minimum age but accepts updated hours',async()=>{
  const date='2026-10-22',periods=[[630,870],[1260,1320]];
  let sends=0;
  const store=storage(),key='date:6.2:'+date;
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>{sends++;return reply({ok:true,result:{message_id:300+sends}})}
  });
  const published=async(extra={})=>(await (await object.fetch(new Request(
    'https://state.internal/publish',{method:'POST',body:JSON.stringify({
      date,periods,line1Periods:[],text:formatPlazaSchedule(date,periods),source:'auto',...extra
    })}))).json());
  const old=new Date(Date.now()-180000).toISOString();
  await store.put(key,{pending:{fingerprint:scheduleFingerprint(date,periods,[]),startedAt:old}});
  assert.equal((await published()).status,'pending');
  assert.equal((await published({recovery:{confirmedMissing:true,pendingSince:'wrong'}})).status,'recovery-refused');
  const recent=new Date().toISOString();
  await store.put(key,{pending:{fingerprint:scheduleFingerprint(date,periods,[]),startedAt:recent}});
  assert.equal((await published({recovery:{confirmedMissing:true,pendingSince:recent}})).status,'recovery-refused');
  await store.put(key,{pending:{fingerprint:scheduleFingerprint(date,periods,[]),startedAt:old}});
  assert.equal(sends,0);
  const revised=[[630,900]];
  const a=await published({periods:revised,recovery:{confirmedMissing:true,pendingSince:old}});
  assert.equal(a.status,'published');
  assert.equal(a.messageId,301);
  assert.equal(sends,1);
  assert.equal((await published({recovery:{confirmedMissing:true,pendingSince:old}})).status,'recovery-refused');
  assert.equal((await published({periods:revised})).status,'unchanged');
  assert.equal(sends,1,'repeated confirmation and cron never send duplicates');
});

test('changed 24 October hours supersede an old pending attempt exactly once across concurrent cron runs',async()=>{
  const date='2026-10-24',store=storage(),key='date:6.2:'+date;
  const older=[[900,1140]],current=[[900,1110]];
  await store.put(key,{pending:{
    fingerprint:scheduleFingerprint(date,older,[]),
    startedAt:new Date(Date.now()-180000).toISOString()
  }});
  const calls=[];
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',TEST_FETCH:async(_url,options)=>{
      calls.push(JSON.parse(options.body));
      return reply({ok:true,result:{message_id:2400}});
    }
  });
  const publish=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date,periods:current,line1Periods:[],text:formatPlazaSchedule(date,current),source:'auto'})
  }));
  const results=await Promise.all([publish(),publish(),publish()]);
  assert.deepEqual(await Promise.all(results.map(async r=>(await r.json()).status)),
    ['published','unchanged','unchanged']);
  assert.equal(calls.length,1);
  assert.match(calls[0].text,/15:00–18:30/);
  assert.equal(store.data.get(key).pending,undefined);
  assert.equal(store.data.get(key).fingerprint,scheduleFingerprint(date,current,[]));
});

test('unchanged uncertain delivery and a recent changed attempt still cannot be retried automatically',async()=>{
  const date='2026-10-24',store=storage(),key='date:6.2:'+date;
  const older=[[900,1140]],current=[[900,1110]];
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',
    TEST_FETCH:async()=>{assert.fail('must not send an uncertain duplicate');}
  });
  const publish=periods=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date,periods,line1Periods:[],text:formatPlazaSchedule(date,periods),source:'auto'})
  }));
  await store.put(key,{pending:{fingerprint:scheduleFingerprint(date,older,[]),
    startedAt:new Date(Date.now()-180000).toISOString()}});
  assert.equal((await (await publish(older)).json()).status,'pending');
  await store.put(key,{pending:{fingerprint:scheduleFingerprint(date,older,[]),
    startedAt:new Date().toISOString()}});
  assert.equal((await (await publish(current)).json()).status,'pending');
});

test('definite rejection of a superseding version clears the obsolete pending marker for later retry',async()=>{
  const date='2026-10-24',store=storage(),key='date:6.2:'+date;
  const periods=[[900,1110]];
  await store.put(key,{pending:{fingerprint:scheduleFingerprint(date,[[900,1140]],[]),
    startedAt:new Date(Date.now()-180000).toISOString()}});
  let calls=0;
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',TEST_FETCH:async()=>++calls===1
      ?reply({ok:false,description:'Too Many Requests'},429)
      :reply({ok:true,result:{message_id:2401}})
  });
  const publish=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date,periods,line1Periods:[],text:formatPlazaSchedule(date,periods),source:'auto'})
  }));
  assert.equal((await (await publish()).json()).status,'error');
  assert.equal(store.data.has(key),false);
  assert.equal((await (await publish()).json()).status,'published');
  assert.equal(calls,2);
});

test('only signed Plaza owner can recover missing 22 October timetable after confirmation',async()=>{
  const date='2026-10-22',now=new Date('2026-10-21T18:20:00Z');
  const periods=[[630,870],[1260,1320]],feedData={
    confirmedSchedules:{[date]:Object.fromEntries(
      GROUPS.map(g=>[g,g==='6.2'?periods:[]]))}
  };
  const store=storage(),startedAt=new Date(Date.now()-180000).toISOString();
  await store.put('date:6.2:'+date,{pending:{
    fingerprint:scheduleFingerprint(date,[[630,900],[1260,1320]],[]),startedAt
  }});
  const calls=[];
  const publisher=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'@plazakvartal_svitlo',
    TEST_FETCH:async(_url,opts)=>{
      const data=JSON.parse(opts.body);
      calls.push(data);
      return reply({ok:true,result:{message_id:calls.length+1000}});
    }
  });
  const env={
    BOT_TOKEN:'fake',CHANNEL_ID:'@plazakvartal_svitlo',
    WEBHOOK_SECRET:'signed-only',ADMIN_TELEGRAM_ID:'100',
    SCHEDULE_STATE:{idFromName:()=>1,get:()=>({
      fetch:(url,options)=>publisher.fetch(
        url instanceof Request?url:new Request(url,options))
    })},
    TEST_SOURCE_FETCH:async()=>reply(feedData),
    TEST_FETCH:async(_url,opts)=>{
      const data=JSON.parse(opts.body);
      calls.push(data);
      return reply({ok:true,result:{message_id:calls.length+1000}});
    }
  };
  const msg=(id,value,secret='signed-only')=>
    new Request('https://plazagrafik.workers.dev/telegram',{
      method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},
      body:JSON.stringify({message:{chat:{type:'private',id},from:{id},text:value}})
    });
  assert.equal((await handleTelegramWebhook(msg(100,'/recover62 '+date,'wrong'),env,{now})).status,403);
  assert.equal((await handleTelegramWebhook(msg(101,'/recover62 '+date+' CONFIRM'),env,{now})).status,200);
  assert.equal(calls.length,0);
  assert.equal((await handleTelegramWebhook(msg(100,'/recover62 '+date),env,{now})).status,200);
  assert.equal(calls.length,1,'preview only sends private warning');
  assert.match(calls[0].text,/CONFIRM/);
  assert.equal(calls[0].chat_id,'100');
  assert.equal((await handleTelegramWebhook(msg(100,'/recover62 '+date+' CONFIRM'),env,{now})).status,200);
  const channelPosts=calls.filter(x=>x.chat_id==='@plazakvartal_svitlo');
  assert.equal(channelPosts.length,1);
  assert.match(channelPosts[0].text,/10:30–14:30/);
  assert.match(channelPosts[0].text,/21:00–22:00/);
  assert.equal(store.data.get('date:6.2:'+date).status,'published');
  assert.equal((await handleTelegramWebhook(msg(100,'/recover62 '+date+' CONFIRM'),env,{now})).status,200);
  assert.equal(calls.filter(x=>x.chat_id==='@plazakvartal_svitlo').length,1,
    'double confirmation cannot resend');
});

test('adds durations to both lines by editing the existing post once',async()=>{
  const store=storage();
  const line1Periods=[[0,30],[1140,1440]],periods=[[360,540],[840,1170]];
  const text=formatPlazaSchedule(DATE,periods,{
    today:'2026-10-16',line1Periods,updated:true,changed:'line2'
  }).replace(/ \(\d+\.\d год\)$/gmu,'');
  const key='date:6.2:'+DATE;
  await store.put(key,{messageId:1607,revision:2,text,
    fingerprint:scheduleFingerprint(DATE,periods,line1Periods)});
  const calls=[];
  const object=new Group22Publisher({storage:store},{
    BOT_TOKEN:'fake',CHANNEL_ID:'-100123',TEST_FETCH:async(url,options)=>{
      assert.match(String(url),/\/editMessageText$/);
      calls.push(JSON.parse(options.body));
      return reply({ok:true,result:{message_id:1607}});
    }
  });
  const publish=()=>object.fetch(new Request('https://state.internal/publish',{
    method:'POST',body:JSON.stringify({date:DATE,periods,line1Periods})
  })).then(r=>r.json());
  assert.equal((await publish()).messageId,1607);
  assert.equal((await publish()).status,'unchanged');
  assert.equal(calls.length,1);
  assert.equal(calls[0].message_id,1607);
  assert.match(calls[0].text,/на завтра/);
  assert.match(calls[0].text,/Змінилася лінія 2/);
  assert.match(calls[0].text,/00:00–00:30 \(0\.5 год\)/);
  assert.match(calls[0].text,/19:00–24:00 \(5\.0 год\)/);
  assert.match(calls[0].text,/06:00–09:00 \(3\.0 год\)/);
  assert.match(calls[0].text,/14:00–19:30 \(5\.5 год\)/);
  assert.equal(store.data.get(key).revision,2);
});
