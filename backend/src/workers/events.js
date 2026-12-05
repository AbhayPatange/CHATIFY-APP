import { Kafka, logLevel } from "kafkajs";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import { connectDB, disconnectDB } from "../lib/db.js";
import { Outbox, Stream } from "../lib/outbox.js";
import Message from "../models/Message.js";

const kafka=new Kafka({clientId:"pinglet",brokers:process.env.KAFKA_BROKERS.split(","),logLevel:logLevel.ERROR});
const topic="chat.message.created";
let running=true;
for (const signal of ["SIGINT","SIGTERM"]) process.once(signal,()=>{running=false;});
const admin=kafka.admin();
await admin.connect();
await admin.createTopics({topics:[topic,"chat.message.dlq"].map(topic=>({topic,numPartitions:6,replicationFactor:Number(process.env.KAFKA_REPLICATION_FACTOR || 1)}))});
await admin.disconnect();
await connectDB();
const producer=kafka.producer({idempotent:true,maxInFlightRequests:1});
await producer.connect();
try {
  if (process.argv[2]==="publish") {
    while(running) {
      const pending=await Outbox.find().sort({_id:1}).limit(100).lean();
      if (!pending.length) {await delay(250);continue;}
      for(const candidate of pending) {
        const stream=await Stream.findById(candidate.stream).lean();
        const next = stream.published + 1;
        // Different API hosts can allocate ObjectIds out of conversation order.
        const row = candidate.sequence > next
          ? await Outbox.findOne({stream:candidate.stream,sequence:next}).lean()
          : candidate;
        if (!row) throw new Error("Outbox predecessor is missing");
        if(next===row.sequence) {
          const event={version:1,id:String(row._id),conversationId:row.stream,sequence:row.sequence,messageId:String(row.messageId)};
          await producer.send({topic,acks:-1,messages:[{key:row.stream,value:JSON.stringify(event)}]});
          await Stream.updateOne({_id:row.stream,published:row.sequence-1},{$set:{published:row.sequence}});
        }
        await Outbox.deleteOne({_id:row._id});
      }
    }
  } else if(process.argv[2]==="deliver") {
    const redis=createClient({url:process.env.REDIS_URL,disableOfflineQueue:true});
    redis.on("error",()=>console.error("Delivery Redis unavailable"));
    await redis.connect();
    const consumer=kafka.consumer({groupId:"chat-delivery-v1"});
    await consumer.connect();await consumer.subscribe({topic,fromBeginning:true});
    try {
      await consumer.run({autoCommit:false,eachMessage:async({partition,message})=>{
        let event;
        try {
          event=JSON.parse(message.value.toString());
          if(event.version!==1 || event.conversationId!==message.key?.toString() || !/^[a-f0-9]{24}$/.test(event.messageId) || !Number.isSafeInteger(event.sequence)) throw new Error();
        } catch {
          await producer.send({topic:"chat.message.dlq",messages:[{key:message.key,value:JSON.stringify({topic,partition,offset:message.offset,reason:"invalid event envelope"})}]});
          event=null;
        }
        if(event) {
          const saved=await Message.findOne({_id:event.messageId,conversationId:event.conversationId,sequence:event.sequence}).lean();
          if(!saved) throw new Error("Event refers to a missing message");
          await redis.publish("pinglet:delivery:v1",JSON.stringify(saved));
        }
        await consumer.commitOffsets([{topic,partition,offset:String(BigInt(message.offset)+1n)}]);
      }});
      while(running) await delay(250);
    } finally {await consumer.disconnect();redis.destroy();}
  } else throw new Error("Choose publish or deliver");
} finally {await producer.disconnect();await disconnectDB();}
