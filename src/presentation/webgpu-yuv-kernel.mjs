// Raw-plane kernel. Apple/CV compensation is available only through explicit
// diagnostic modes, never inferred from a neutral startup probe.
import { hdrPreviewWgsl } from './hdr-shader.ts';
export const yuvKernel = `
@group(0) @binding(0) var<storage,read> bytes:array<u32>;
@group(0) @binding(1) var<uniform> p:array<vec4f,12>;
${hdrPreviewWgsl}
fn codeAt(i:u32)->f32 {
 // Read both bytes from one word except for an unaligned 16-bit sample
 // straddling the boundary. Padding outside the declared bit depth is inert.
 let index=i/4u;
 let byte=i%4u;
 var v=bytes[index]>>(byte*8u);
 if(p[2].x>1 && byte==3u){v=v|(bytes[index+1u]<<8u);}
 return f32((v>>u32(p[2].y))&u32(p[2].w));
}
fn planeCode(c:u32,xy:vec2f)->f32{
 var plane=c;if(c>0u&&p[2].z>0){plane=1u;}
 let planeInfo=p[3u+plane];
 let shape=planeInfo;
 var lower=vec2f(0);var upper=vec2f(f32(bitcast<u32>(shape.z)),f32(bitcast<u32>(shape.w)))-1;
 if(c>0u){lower=floor(p[1].xy/p[1].zw);upper=min(upper,ceil((p[1].xy+p[0].xy)/p[1].zw)-1);}
 let pos=clamp(xy,lower,upper);
 var offset=bitcast<u32>(planeInfo.x)+u32(pos.y)*bitcast<u32>(planeInfo.y)+u32(pos.x)*u32(p[2].x);
 if(c>0u&&p[2].z>0){offset=bitcast<u32>(planeInfo.x)+u32(pos.y)*bitcast<u32>(planeInfo.y)+u32(pos.x)*u32(p[2].x)*2u+select(0u,u32(p[2].x),c==2u);}
 return codeAt(offset);
}
fn component(c:u32,xy:vec2f)->f32{
 if(c==0u){return planeCode(c,xy);}
 let pos=(xy-p[9].xy)/p[1].zw;let base=floor(pos);let w=fract(pos);
 return mix(mix(planeCode(c,base),planeCode(c,base+vec2f(1,0)),w.x),mix(planeCode(c,base+vec2f(0,1)),planeCode(c,base+vec2f(1,1)),w.x),w.y);
}
// Two adjacent luma coordinates need at most three texels per chroma row.
// Reuse their common footprint before applying the four separate RGB transforms.
fn chromaRow(c:u32,cols:vec2f,weights:vec2f,row:f32)->vec2f {
 let left=planeCode(c,vec2f(cols.x,row));
 let middle=planeCode(c,vec2f(cols.x+1,row));
 if(cols.x==cols.y){return mix(vec2f(left),vec2f(middle),weights);}
 let right=planeCode(c,vec2f(cols.y+1,row));
 return mix(vec2f(left,middle),vec2f(middle,right),weights);
}
fn chromaQuad(c:u32,lo:vec2f,hi:vec2f)->vec4f {
 let coords=(vec4f(lo,hi)-p[9].xyxy)/p[1].zwzw;
 let base=floor(coords);
 let w=fract(coords);
 let top=chromaRow(c,base.xz,w.xz,base.y);
 let middle=chromaRow(c,base.xz,w.xz,base.y+1);
 let first=mix(top,middle,w.y);
 if(base.y==base.w){return vec4f(first,mix(top,middle,w.w));}
 let bottom=chromaRow(c,base.xz,w.xz,base.w+1);
 return vec4f(first,mix(middle,bottom,w.w));
}
fn srgb(x:vec3f)->vec3f {return select(12.92*x,1.055*pow(max(x,vec3f(0)),vec3f(1.0/2.4))-0.055,x>vec3f(0.0031308));}
fn rgbFromCodes(yCode:f32,uCode:f32,vCode:f32)->vec3f {
 let maxCode=p[2].w;let scale=p[6].x;let full=p[6].y>0;
 var y=(yCode-select(16*scale,0.0,full))/select(219*scale,maxCode,full);
 var cb=(uCode-128*scale)/select(224*scale,maxCode,full);
 var cr=(vCode-128*scale)/select(224*scale,maxCode,full);
 if(p[0].w>0.5){
   var gray=y;
   if(p[0].w>1.5){gray=select(cb,cr,p[0].w>2.5)+0.5;}
   return vec3f(clamp(gray,0.0,1.0));
 }
 if(p[7].z>0){
   y=floor(clamp(y,0.0,1.0)*255.0)/255.0;
   cb=(floor(clamp(cb*255.0+128.0,0.0,255.0)+0.5)-127.5)/255.0;
   cr=(floor(clamp(cr*255.0+128.0,0.0,255.0)+0.5)-127.5)/255.0;
 }
 let kr=p[6].z;let kb=p[6].w;let kg=1-kr-kb;
 var rgb=vec3f(y+2*(1-kr)*cr,y-2*kb*(1-kb)/kg*cb-2*kr*(1-kr)/kg*cr,y+2*(1-kb)*cb);
 if(p[11].x>0.5){
   if(p[11].y>0.5){return hdrOutputP3(rgb,p[11].x,p[10],p[11].z);}
   rgb=hdrPreview(rgb,p[11].x,p[10]);
 }
 else if(p[7].x>0||p[0].z>0){
   var c=select(max(rgb,vec3f(0))/12.92,pow((max(rgb,vec3f(0))+0.055)/1.055,vec3f(2.4)),rgb>vec3f(0.04045));
   if(p[7].x>0){c=sign(rgb)*pow(abs(rgb),vec3f(p[7].x));}
   if(p[0].z==1){c=vec3f(dot(c,vec3f(0.93954206,0.05018136,0.01027658)),dot(c,vec3f(0.01777222,0.96579286,0.01643491)),dot(c,vec3f(-0.00162160,-0.00436975,1.00599135)));}
   else if(p[0].z==2){c=vec3f(1.04404321*c.r-0.04404321*c.g,c.g,0.01179338*c.g+0.98820662*c.b);}
   else if(p[0].z==3){c=vec3f(dot(c,vec3f(1.660491,-0.587641,-0.072850)),dot(c,vec3f(-0.124550,1.132900,-0.008349)),dot(c,vec3f(-0.018151,-0.100579,1.118730)));}
   rgb=srgb(c);
 }
 rgb=clamp(rgb,vec3f(0),vec3f(1));
 if(p[11].y>0.5){return sdrOutputP3(rgb);}
 return rgb;
}
struct V{@builtin(position) pos:vec4f,@location(0) uv:vec2f}
@vertex fn vs(@builtin(vertex_index)i:u32)->V{
 var v=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));var o:V;o.pos=vec4f(v[i],0,1);o.uv=vec2f((v[i].x+1)*0.5,(1-v[i].y)*0.5);return o;
}
@fragment fn fs(v:V)->@location(0) vec4f{
 var uv=(v.pos.xy-p[8].xy)/p[8].zw;
 if(any(uv<vec2f(0))||any(uv>=vec2f(1))){discard;}
 if(p[7].w==90){uv=vec2f(uv.y,1-uv.x);}else if(p[7].w==180){uv=1-uv;}else if(p[7].w==270){uv=vec2f(1-uv.y,uv.x);}
 let xy=uv*p[0].xy+p[1].xy-0.5;
 let lower=p[1].xy;
 let upper=lower+p[0].xy-1;
 if(p[7].y>0){
   let a=floor(xy);
   let w=fract(xy);
   let lo=clamp(a,lower,upper);
   let hi=clamp(a+1,lower,upper);
   let u=chromaQuad(1u,lo,hi);
   let vCode=chromaQuad(2u,lo,hi);
   let tl=rgbFromCodes(planeCode(0u,lo),u.x,vCode.x);
   let tr=rgbFromCodes(planeCode(0u,vec2f(hi.x,lo.y)),u.y,vCode.y);
   let bl=rgbFromCodes(planeCode(0u,vec2f(lo.x,hi.y)),u.z,vCode.z);
   let br=rgbFromCodes(planeCode(0u,hi),u.w,vCode.w);
   return vec4f(mix(mix(tl,tr,w.x),mix(bl,br,w.x),w.y),1);
 }
 let at=clamp(floor(xy+0.5),lower,upper);
 return vec4f(rgbFromCodes(planeCode(0u,at),component(1u,at),component(2u,at)),1);
}`;
