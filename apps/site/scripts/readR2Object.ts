/** Build-only read access to the existing R2 analytics/trending.json artifact (MIG-0509 U02).
 * This is never used inside a Worker request. No R2 writes or token logging.
 */
export const MAX_R2_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_R2_JSON_CHUNKS = 65_536;
export const R2_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_R2_BUILD_BUCKET = "flamenode-storage";
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export async function readR2Json(options: {
  accountId: string; bucket: string; key: string; token: string;
  fetchFn?: typeof fetch; maxBytes?: number;
}): Promise<unknown | null> {
  const {accountId,bucket,key,token}=options;
  const maxBytes=options.maxBytes ?? MAX_R2_JSON_BYTES;
  if (!ACCOUNT_ID.test(accountId)||!BUCKET.test(bucket)||!token ||
      !key||key.startsWith("/")||key.split("/").some(x=>!x||x==="."||x==="..") ||
      !Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_R2_JSON_BYTES)
    throw new Error("R2 read requires account, bucket, object key and a read-only token");
  const url="https://api.cloudflare.com/client/v4/accounts/"+accountId+
    "/r2/buckets/"+encodeURIComponent(bucket)+"/objects/"+
    key.split("/").map(encodeURIComponent).join("/");
  let response: Response;
  try {
    response=await (options.fetchFn??fetch)(url,{
      method:"GET",redirect:"error",headers:{Authorization:"Bearer "+token},
      signal:AbortSignal.timeout(R2_READ_TIMEOUT_MS),
    });
  }catch{
    throw new Error("R2 read failed (network or timeout)");
  }
  // Disposal is best effort: a stalled source must not delay a terminal result.
  const discardBody=()=>{try {void response.body?.cancel().catch(()=>undefined);} catch { /* Preserve the result. */ }};
  if(response.redirected){discardBody();throw new Error("R2 read failed (redirect)");}
  if(response.status===404){discardBody();return null;}
  if(response.status!==200){discardBody();throw new Error("R2 read failed (status="+response.status+")");}
  if(response.headers.has("content-range")){discardBody();throw new Error("R2 read failed (incomplete response)");}
  const size=Number(response.headers.get("content-length")??"0");
  const budgetError=new Error("R2 object exceeds build JSON byte budget");
  if(size>maxBytes){discardBody();throw budgetError;}
  if(!response.body)throw new Error("R2 object response body missing");
  const reader=response.body.getReader();
  let total=0;
  let fragments=0;
  // Transport segmentation is not a memory bound. Copy each chunk into a
  // geometrically grown buffer instead of retaining every transport view
  // (and its possibly larger backing allocation). Never exceed maxBytes.
  let bytes=new Uint8Array(0);
  try {
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      // Bound work as well as bytes: zero-length or tiny chunks still cost one read.
      if(++fragments>MAX_R2_JSON_CHUNKS)throw new Error("R2 response fragment count exceeds limit");
      if(!(value instanceof Uint8Array))throw new Error("invalid stream chunk");
      const next=total+value.byteLength;
      if(next>maxBytes)throw budgetError;
      if(next>bytes.length){
        const capacity=Math.min(maxBytes,Math.max(next,bytes.length*2,4096));
        const grown=new Uint8Array(capacity);
        grown.set(bytes.subarray(0,total));
        bytes=grown;
      }
      if(value.byteLength)bytes.set(value,total);
      total=next;
    }
  }catch(error){
    try {void reader.cancel().catch(()=>undefined);} catch { /* Preserve the failure. */ }
    if(error===budgetError)throw budgetError;
    throw new Error("R2 read failed (stream)");
  }finally{reader.releaseLock();}
  // Decode only after the complete receipt: a later overflow or read error
  // must still take precedence over malformed UTF-8 in an earlier chunk.
  try {return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,total))) as unknown;}
  catch{throw new Error("R2 object is not valid UTF-8 JSON");}
}
