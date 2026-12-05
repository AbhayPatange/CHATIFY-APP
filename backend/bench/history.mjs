import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { performance } from "node:perf_hooks";

// Only the isolated Compose database is used. Each run owns a new fixture database.
const name="bench_"+randomUUID().replaceAll("-","");
const conn=await mongoose.createConnection("mongodb://mongo:27017/"+name+"?replicaSet=rs0",{serverSelectionTimeoutMS:5000}).asPromise();
try {
  const messages=conn.db.collection("messages");
  const me=new mongoose.Types.ObjectId(), peer=new mongoose.Types.ObjectId();
  const docs=Array.from({length:3000},(_,i)=>({senderId:i%2?me:peer,receiverId:i%2?peer:me,createdAt:new Date(1700000000000+Math.floor(i/100)),text:"fixture"}));
  await messages.insertMany(docs);
  const match={$or:[{senderId:me,receiverId:peer},{senderId:peer,receiverId:me}]};
  async function measure(tieBreaker) {
    const sort=tieBreaker?{createdAt:-1,_id:-1}:{createdAt:-1};
    const seen=new Set(), times=[];let last;
    for (;;) {
      const filter={...match};
      if(last && tieBreaker) filter.$and=[{$or:[{createdAt:{$lt:last.createdAt}},{createdAt:last.createdAt,_id:{$lt:last._id}}]}];
      else if(last) filter.createdAt={$lt:last.createdAt};
      const start=performance.now();
      const page=await messages.find(filter).sort(sort).limit(50).toArray();
      times.push(performance.now()-start);
      if(!page.length) break;
      for(const m of page){assert.ok(!seen.has(String(m._id)));seen.add(String(m._id));}
      last=page.at(-1);
    }
    times.sort((a,b)=>a-b);
    return {retrieved:seen.size,requests:times.length,medianQueryMs:times[Math.floor(times.length/2)],p95QueryMs:times[Math.ceil(times.length*.95)-1]};
  }
  await messages.createIndex({senderId:1,receiverId:1,createdAt:-1});
  const before=await measure(false);
  await messages.createIndex({senderId:1,receiverId:1,createdAt:-1,_id:-1});
  const after=await measure(true);
  assert.equal(after.retrieved,docs.length);
  console.log(JSON.stringify({records:docs.length,pageSize:50,before,after}));
} finally { await conn.dropDatabase(); await conn.close(); }
