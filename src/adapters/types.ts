export type ChannelIdentity={instanceId:string;tenantId:string;userId:string};
// rootMessageId (om_*) is the stable conversation key and reply target; threadId (omt_*) is metadata only.
export type ChannelAddress={instanceId:string;tenantId:string;chatId:string;rootMessageId?:string;threadId?:string};
export type ChannelEvent={eventId:string;identity:ChannelIdentity;address:ChannelAddress;messageId:string;receivedAt:number;kind:'message';text:string}|{eventId:string;identity:ChannelIdentity;address:ChannelAddress;messageId:string;receivedAt:number;kind:'decision';itemId:string;revision:number;materialFingerprint?:string;answer:string};
export type ChannelMessage={deliveryId:string;deliveryUuid?:string;address:ChannelAddress;text:string;replyTo?:string;replaceMessageId?:string;importance?:'important';terminal?:boolean;decision?:{itemId:string;revision:number;materialFingerprint?:string;title:string;owner:string;options:string[];state:string;expiresAt?:number;reviewUrl?:string}};
export type ProgressMessage={deliveryUuid:string;address:ChannelAddress;title:string;text:string};
export type DeliveryReceipt={state:'sent';messageId:string}|{state:'retryable'|'failed'|'unknown';reason:string;retryAfterMs?:number};
export interface ChannelAdapter{readonly kind:string;readonly instanceId:string;readonly capabilities:{update:boolean;actions:boolean};start(accept:(event:ChannelEvent)=>Promise<void>):Promise<void>;stop():Promise<void>;send(message:ChannelMessage):Promise<DeliveryReceipt>;addReaction?(messageId:string,emojiType:string):Promise<string>;removeReaction?(messageId:string,reactionId:string):Promise<void>;createProgress?(message:ProgressMessage):Promise<DeliveryReceipt>;updateProgress?(messageId:string,message:ProgressMessage):Promise<DeliveryReceipt>}
export type SessionReference={runtimeKind:string;sessionId:string;ownerId:string;cwd:string;sessionFile?:string};
export type CoordinatorBinding={endpoint:string;token:string;workId:string};
export type RuntimePolicy={configPath?:string;requiredApprovalGate?:boolean;approvalRoot?:string};
export type StartRequest=RuntimePolicy & {sessionId:string;ownerId:string;cwd:string;provider?:string;model?:string;coordinator?:CoordinatorBinding;readOnly?:boolean};
export type TurnRequest={turnId:string;text:string};
export type CommandReceipt={state:'accepted'|'rejected'|'unknown';commandId:string;reason?:string};
export type ExistingRuntimeEvent={eventId:string;sessionId:string;turnId?:string;kind:'output'|'completed'|'failed'|'unknown'|'blocked';text?:string;reason?:string;checkpoint?:string;requestId?:string;requestMethod?:'select'|'confirm'|'input'|'editor';options?:string[];expiresAt?:number};
export type RuntimeEvent=ExistingRuntimeEvent|{eventId:string;sessionId:string;turnId:string;kind:'tool_started'|'tool_finished';toolName:string};
export interface SessionHandle{readonly reference:SessionReference;readonly events:AsyncIterable<RuntimeEvent>;submit(request:TurnRequest):Promise<CommandReceipt>;cancel(turnId:string):Promise<CommandReceipt>;answer?(requestId:string,value:string):Promise<CommandReceipt>;close():Promise<void>}
export interface AgentRuntime{readonly kind:string;readonly capabilities:{restore:boolean;answer:boolean;steer:boolean};start(request:StartRequest):Promise<SessionHandle>;connect(reference:SessionReference):Promise<SessionHandle>;validatePolicy?(reference:SessionReference,policy:RuntimePolicy):void|Promise<void>;restore?(reference:SessionReference,policy:RuntimePolicy):Promise<SessionHandle>;shutdown?(reference:SessionReference):Promise<CommandReceipt>}
