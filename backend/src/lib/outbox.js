import mongoose from "mongoose";
import Message from "../models/Message.js";

const counterSchema = new mongoose.Schema({ _id: String, allocated: {type:Number,default:0}, published: {type:Number,default:0} }, {versionKey:false});
export const Stream = mongoose.model("ChatStream", counterSchema);
const outboxSchema = new mongoose.Schema({ stream:{type:String,required:true}, sequence:{type:Number,required:true}, messageId:{type:mongoose.Schema.Types.ObjectId,required:true} }, {timestamps:true});
outboxSchema.index({stream:1,sequence:1},{unique:true});
export const Outbox = mongoose.model("ChatOutbox",outboxSchema);

export async function persistMessage(fields) {
  if (!process.env.KAFKA_BROKERS) return Message.create(fields);
  const stream = [String(fields.senderId),String(fields.receiverId)].sort().join(".");
  return mongoose.connection.transaction(async session => {
    const counter = await Stream.findByIdAndUpdate(stream,{$inc:{allocated:1}}, {upsert:true,new:true,session});
    const [message] = await Message.create([{...fields, conversationId:stream, sequence:counter.allocated}],{session});
    await Outbox.create([{stream,sequence:counter.allocated,messageId:message._id}],{session});
    return message;
  },{writeConcern:{w:"majority"},readPreference:"primary"});
}
