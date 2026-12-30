// Raw-plane copy only: never request a browser RGB conversion.
const scope=self as unknown as {onmessage:(event:MessageEvent)=>void;postMessage:(value:unknown,transfer?:Transferable[])=>void};
scope.onmessage=async({data:{id,frame,buffer}}:{data:{id:number;frame:VideoFrame;buffer?:ArrayBuffer}})=>{
  try{
    const rect={x:0,y:0,width:frame.codedWidth,height:frame.codedHeight};
    const size=frame.allocationSize({rect});
    if(buffer?.byteLength!==size)buffer=new ArrayBuffer(size);
    const pixels = new Uint8Array(buffer);
    const start = performance.now();
    const layout = await frame.copyTo(pixels, { rect });
    const copyToMs = performance.now() - start;
    scope.postMessage({ id, buffer, layout, copyToMs }, [buffer]);
  }catch(error){scope.postMessage({id,error:String(error)});}
  finally{frame.close();}
};
