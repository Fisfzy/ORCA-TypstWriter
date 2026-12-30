const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./PDFViewerCore-Cg5NbhU1.js","./EventBus-ClQKsjNR.js","./preload-helper-BQUUbbNx.js","./SimpleLinkService-BV2WZWH2.js","./wheelZoom-LIMo2qTy.js","./zoomAnchor-Bv4ocT3s.js","./jumpPlacement-BQ8WU0Um.js","./EventBus-Di59By14.js"])))=>i.map(i=>d[i]);
import"./disclose-version-xihTtKlq.js";import{Et as e,K as t,Mt as n,Nt as r,Q as i,R as a,St as o,W as s,bt as c,ct as l,et as u,s as d,t as f,z as p}from"./client-DDOvgX9b.js";import{n as m}from"./context-UnEklJnT.js";import{t as h}from"./preload-helper-BQUUbbNx.js";import{t as g}from"./EventBus-ClQKsjNR.js";import{t as _}from"./SimpleLinkService-BV2WZWH2.js";var v=null,y=null,b=null,x=null;async function S(){return v&&y?v:x||(x=(async()=>(v=await h(()=>import(`./pdf-rELvHkft.js`),[],import.meta.url),b=new Worker(new URL(new URL(`pdf.worker-CQQcCew4.js`,import.meta.url).href,``+import.meta.url),{type:`module`}),y=new v.PDFWorker({port:b}),v.GlobalWorkerOptions.workerPort=y.port,v))(),x)}async function C(e,t){let n=await S();if(!n||!y)return null;let r=typeof e==`string`||e instanceof URL?{url:e}:e;return n.getDocument({...r,worker:y,...t?{ownerDocument:t}:{}})}var w;async function T(){w||=(await h(()=>import(`./pdf-rELvHkft.js`),[],import.meta.url)).AnnotationLayer}var E=50,D=.1,O=50,k=Math.PI/6,A=class{state=0;pdfDocument=null;currentPageNumber=1;totalPages=0;hostElement=null;shadowRoot=null;container=null;pageWrapper=null;canvas=null;annotationLayerDiv=null;callbacks;annotationLayer=null;linkService=null;eventBus=null;fullscreenChangeAbortController=null;windowAbortController=null;mouseScrollTimeStamp=0;mouseScrollDelta=0;touchSwipeState=null;renderingPage=!1;currentViewport=null;constructor(e={}){this.callbacks=e}setDocument(e){this.pdfDocument=e,this.totalPages=e?.numPages??0}setCurrentPage(e){this.currentPageNumber=Math.max(1,Math.min(e,this.totalPages))}get active(){return this.state===2||this.state===3}get currentState(){return this.state}async request(){if(this.active||!this.pdfDocument||this.totalPages===0||(this.createPresentationContainer(),!this.container))return!1;this.addFullscreenChangeListeners(),this.notifyStateChange(2);try{return await this.container.requestFullscreen(),!0}catch{return this.removeFullscreenChangeListeners(),this.notifyStateChange(1),this.destroyPresentationContainer(),!1}}async exit(){this.active&&document.fullscreenElement&&await document.exitFullscreen()}nextPage(){return this.currentPageNumber>=this.totalPages?!1:(this.currentPageNumber++,this.renderCurrentPage(),this.callbacks.onPageChange?.(this.currentPageNumber),!0)}previousPage(){return this.currentPageNumber<=1?!1:(this.currentPageNumber--,this.renderCurrentPage(),this.callbacks.onPageChange?.(this.currentPageNumber),!0)}goToPage(e){return e<1||e>this.totalPages?!1:(this.currentPageNumber=e,this.renderCurrentPage(),this.callbacks.onPageChange?.(this.currentPageNumber),!0)}destroy(){this.exit(),this.removeWindowListeners(),this.removeFullscreenChangeListeners(),this.destroyPresentationContainer()}createPresentationContainer(){this.eventBus=new g,this.linkService=new _({eventBus:this.eventBus});let e=this.linkService.goToPage.bind(this.linkService);this.linkService.goToPage=t=>{this.goToPage(t),e(t)},Object.defineProperty(this.linkService,"pagesCount",{get:()=>this.totalPages}),this.hostElement=document.createElement(`div`),this.hostElement.style.cssText=`
			position: fixed;
			top: 0;
			left: 0;
			width: 100%;
			height: 100%;
			z-index: 999999;
		`,this.shadowRoot=this.hostElement.attachShadow({mode:`open`});let t=document.createElement(`style`);t.textContent=this.getPresentationStyles(),this.shadowRoot.appendChild(t),this.container=document.createElement(`div`),this.container.className=`pdf-presentation-container`,this.pageWrapper=document.createElement(`div`),this.pageWrapper.className=`page-wrapper`,this.canvas=document.createElement(`canvas`),this.canvas.className=`presentation-canvas`,this.annotationLayerDiv=document.createElement(`div`),this.annotationLayerDiv.className=`annotationLayer`,this.pageWrapper.appendChild(this.canvas),this.pageWrapper.appendChild(this.annotationLayerDiv),this.container.appendChild(this.pageWrapper),this.shadowRoot.appendChild(this.container),document.body.appendChild(this.hostElement)}getPresentationStyles(){return`
			.pdf-presentation-container {
				width: 100%;
				height: 100%;
				background-color: #000;
				display: flex;
				align-items: center;
				justify-content: center;
			}

			.page-wrapper {
				position: relative;
			}

			.presentation-canvas {
				display: block;
				position: relative;
				z-index: 0;
			}

			.annotationLayer {
				position: absolute;
				top: 0;
				left: 0;
				pointer-events: none;
				transform-origin: 0 0;
				z-index: 1;
			}

			.annotationLayer section {
				position: absolute;
				text-align: initial;
				pointer-events: auto;
				box-sizing: border-box;
				transform-origin: 0 0;
				user-select: none;
			}

			.annotationLayer .linkAnnotation > a,
			.annotationLayer .buttonWidgetAnnotation.pushButton > a {
				position: absolute;
				font-size: 1em;
				top: 0;
				left: 0;
				width: 100%;
				height: 100%;
			}

			.annotationLayer .linkAnnotation > a:hover,
			.annotationLayer .buttonWidgetAnnotation.pushButton > a:hover {
				opacity: 0.2;
				background-color: rgb(255 255 0);
				box-shadow: 0 2px 10px rgb(255 255 0);
			}

			.annotationLayer .linkAnnotation.hasBorder:hover {
				background-color: rgb(255 255 0 / 0.2);
			}
		`}destroyPresentationContainer(){this.hostElement&&(this.hostElement.remove(),this.hostElement=null,this.shadowRoot=null,this.container=null,this.pageWrapper=null,this.canvas=null,this.annotationLayerDiv=null),this.annotationLayer=null,this.linkService=null,this.eventBus?.destroy(),this.eventBus=null,this.currentViewport=null}async renderCurrentPage(){if(this.pdfDocument&&this.canvas&&this.container&&!this.renderingPage){this.renderingPage=!0;try{let e=await this.pdfDocument.getPage(this.currentPageNumber),t=window.innerWidth,n=window.innerHeight,r=e.getViewport({scale:1,rotation:0}),i=r.width,a=r.height,o=t/i,s=n/a,c=Math.min(o,s),l=e.getViewport({scale:c,rotation:0});this.currentViewport=l,this.canvas.width=l.width,this.canvas.height=l.height;let u=this.canvas.getContext(`2d`);if(!u)return;u.fillStyle=`#fff`,u.fillRect(0,0,this.canvas.width,this.canvas.height),await e.render({canvasContext:u,viewport:l,canvas:this.canvas}).promise,this.pageWrapper&&(this.pageWrapper.style.width=`${this.canvas.width}px`,this.pageWrapper.style.height=`${this.canvas.height}px`),await this.renderAnnotationLayer(e,l)}catch(e){console.error(`Failed to render presentation page:`,e)}finally{this.renderingPage=!1}}}async renderAnnotationLayer(e,t){if(this.annotationLayerDiv&&this.linkService)try{await T(),this.annotationLayerDiv.innerHTML=``;let n=Math.floor(t.width),r=Math.floor(t.height);this.annotationLayerDiv.style.setProperty(`--scale-factor`,`1`),this.annotationLayerDiv.style.setProperty(`--total-scale-factor`,`1`),this.annotationLayerDiv.style.setProperty(`--scale-round-x`,`1px`),this.annotationLayerDiv.style.setProperty(`--scale-round-y`,`1px`);let i=await e.getAnnotations({intent:`display`});if(i.length===0)return;this.linkService.setDocument(this.pdfDocument),this.annotationLayer=new w({div:this.annotationLayerDiv,accessibilityManager:null,annotationCanvasMap:null,annotationEditorUIManager:null,page:e,viewport:t.clone({dontFlip:!0}),structTreeLayer:null,commentManager:null,linkService:this.linkService,annotationStorage:null}),await this.annotationLayer.render({annotations:i,imageResourcesPath:``,renderForms:!1,linkService:this.linkService,downloadManager:void 0,annotationStorage:null,enableScripting:!1,hasJSActions:!1,fieldObjects:null}),this.annotationLayerDiv.style.width=`${n}px`,this.annotationLayerDiv.style.height=`${r}px`}catch(e){console.error(`Failed to render presentation annotation layer:`,e)}}notifyStateChange(e){this.state=e,this.callbacks.onStateChange?.(e)}enter(){this.notifyStateChange(3),this.addWindowListeners(),this.renderCurrentPage(),document.getSelection()?.empty()}doExit(){this.removeWindowListeners(),this.destroyPresentationContainer(),this.resetMouseScrollState(),this.removeFullscreenChangeListeners(),this.notifyStateChange(1)}handleMouseWheel=e=>{if(!this.active)return;e.preventDefault();let t=this.normalizeWheelDelta(e),n=Date.now(),r=this.mouseScrollTimeStamp;if(!(n>r&&n-r<E)&&((this.mouseScrollDelta>0&&t<0||this.mouseScrollDelta<0&&t>0)&&this.resetMouseScrollState(),this.mouseScrollDelta+=t,Math.abs(this.mouseScrollDelta)>=D)){let e=this.mouseScrollDelta;this.resetMouseScrollState(),(e>0?this.previousPage():this.nextPage())&&(this.mouseScrollTimeStamp=n)}};normalizeWheelDelta(e){let t=Math.hypot(e.deltaX,e.deltaY),n=Math.atan2(e.deltaY,e.deltaX);return-.25*Math.PI<n&&n<.75*Math.PI&&(t=-t),e.deltaMode===WheelEvent.DOM_DELTA_LINE?t*=30:e.deltaMode===WheelEvent.DOM_DELTA_PAGE&&(t*=300),t/30}handleMouseDown=e=>{e.target.closest(`.annotationLayer a`)||(e.button===0?(e.preventDefault(),e.shiftKey?this.previousPage():this.nextPage()):e.button===2&&(e.preventDefault(),this.previousPage()))};handleKeyDown=e=>{if(this.active)switch(this.resetMouseScrollState(),e.key){case`ArrowRight`:case`ArrowDown`:case` `:case`PageDown`:case`Enter`:e.preventDefault(),this.nextPage();break;case`ArrowLeft`:case`ArrowUp`:case`PageUp`:case`Backspace`:e.preventDefault(),this.previousPage();break;case`Home`:e.preventDefault(),this.goToPage(1);break;case`End`:e.preventDefault(),this.goToPage(this.totalPages)}};handleContextMenu=e=>{e.preventDefault()};handleTouchSwipe=e=>{if(this.active){if(e.touches.length>1)this.touchSwipeState=null;else switch(e.type){case`touchstart`:this.touchSwipeState={startX:e.touches[0].pageX,startY:e.touches[0].pageY,endX:e.touches[0].pageX,endY:e.touches[0].pageY};break;case`touchmove`:if(this.touchSwipeState===null)return;this.touchSwipeState.endX=e.touches[0].pageX,this.touchSwipeState.endY=e.touches[0].pageY,e.preventDefault();break;case`touchend`:{if(this.touchSwipeState===null)return;let e=this.touchSwipeState.endX-this.touchSwipeState.startX,t=this.touchSwipeState.endY-this.touchSwipeState.startY,n=Math.abs(Math.atan2(t,e)),r=0;Math.abs(e)>O&&(n<=k||n>=Math.PI-k)?r=e:Math.abs(t)>O&&Math.abs(n-Math.PI/2)<=k&&(r=t),r>0?this.previousPage():r<0&&this.nextPage(),this.touchSwipeState=null;break}}}};handleResize=()=>{this.active&&this.renderCurrentPage()};resetMouseScrollState(){this.mouseScrollTimeStamp=0,this.mouseScrollDelta=0}addWindowListeners(){if(this.windowAbortController)return;this.windowAbortController=new AbortController;let{signal:e}=this.windowAbortController;window.addEventListener(`mousedown`,this.handleMouseDown,{signal:e}),window.addEventListener(`wheel`,this.handleMouseWheel,{passive:!1,signal:e}),window.addEventListener(`keydown`,this.handleKeyDown,{signal:e}),window.addEventListener(`contextmenu`,this.handleContextMenu,{signal:e}),window.addEventListener(`touchstart`,this.handleTouchSwipe,{signal:e}),window.addEventListener(`touchmove`,this.handleTouchSwipe,{passive:!1,signal:e}),window.addEventListener(`touchend`,this.handleTouchSwipe,{signal:e}),window.addEventListener(`resize`,this.handleResize,{signal:e})}removeWindowListeners(){this.windowAbortController?.abort(),this.windowAbortController=null}addFullscreenChangeListeners(){this.fullscreenChangeAbortController||(this.fullscreenChangeAbortController=new AbortController,window.addEventListener(`fullscreenchange`,()=>{document.fullscreenElement?this.enter():this.doExit()},{signal:this.fullscreenChangeAbortController.signal}))}removeFullscreenChangeListeners(){this.fullscreenChangeAbortController?.abort(),this.fullscreenChangeAbortController=null}},j=`
/* CSS Custom Properties with defaults (scrollbar vars default at their use sites, so the
   pdf-custom-scrollbar rules see unset props and fall back per-declaration) */
.pdf-renderer-container {
	--pdf-background-color: #e8e8e8;
	--pdf-page-shadow: 0 2px 8px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08);

	display: flex;
	flex-direction: column;
	width: 100%;
	height: 100%;
	background-color: var(--pdf-background-color);
	overflow: hidden;
	/* containing block for the reload snapshot overlay (the frozen page clones) */
	position: relative;
}

/* Scroll container */
.pdf-scroll-container {
	flex: 1;
	overflow: auto;
	position: relative;
	background-color: var(--pdf-background-color);
	/* a transparent border, not padding: moves the scrollbar in and leaves the ground reaching the edge */
	border-right: var(--pdf-scroll-inset-right, 0) solid transparent;
	scroll-padding-top: var(--pdf-top-inset, 0);
}

/* Scrollbar: native unless the host passes any scrollbar-* prop (.pdf-custom-scrollbar), so an
   unstyled viewer matches the host page's scrollers. No standard scrollbar-color/width here:
   Chromium ignores the ::-webkit-scrollbar pseudos once those are set. */
.pdf-custom-scrollbar .pdf-scroll-container::-webkit-scrollbar {
	width: var(--pdf-scrollbar-width, 10px);
	height: var(--pdf-scrollbar-width, 10px);
}

.pdf-custom-scrollbar .pdf-scroll-container::-webkit-scrollbar-track,
.pdf-custom-scrollbar .pdf-scroll-container::-webkit-scrollbar-corner {
	background: var(--pdf-scrollbar-track-color, transparent);
}

.pdf-custom-scrollbar .pdf-scroll-container::-webkit-scrollbar-thumb {
	background-color: var(--pdf-scrollbar-thumb-color, #888);
	border-radius: calc(var(--pdf-scrollbar-width, 10px) / 2);
	border: 2px solid transparent;
	background-clip: padding-box;
}

.pdf-custom-scrollbar .pdf-scroll-container::-webkit-scrollbar-thumb:hover {
	background-color: var(--pdf-scrollbar-thumb-hover-color, #666);
}

/* Viewer - dynamically created */
.pdfViewer {
	display: flex;
	flex-direction: column;
	align-items: center;
	padding: var(--pdf-top-inset, 20px) 20px 20px;
	gap: 16px;
	min-width: fit-content;
}

/* Page - dynamically created with CSS variables for text layer */
.page {
	--user-unit: 1;
	--total-scale-factor: calc(var(--scale-factor, 1) * var(--user-unit));
	--scale-round-x: 1px;
	--scale-round-y: 1px;

	position: relative;
	background-color: white;
	box-shadow: var(--pdf-page-shadow);
	border-radius: 2px;
	margin: 0;
	direction: ltr;
}

.page .canvasWrapper {
	position: absolute;
	inset: 0;
	overflow: hidden;
	z-index: 0;
}

.page .pdf-canvas {
	display: block;
}

/* Dark mode (host sets .pdf-dark on the container): render the pages themselves dark by inverting
   the rasterized canvas — invert() flips white paper to near-black and text to off-white, and
   hue-rotate(180deg) flips the inverted hues back so colors stay recognizable (blue stays blue).
   ONLY the canvas is filtered: the text layer, selection highlights, SyncTeX flash overlay and
   annotation links sit above it and keep their true colors. */
.pdf-renderer-container.pdf-dark .page {
	background-color: #1c1d20; /* pre-render placeholder — don't flash white while a page rasterizes */
}
.pdf-renderer-container.pdf-dark .pdf-canvas {
	filter: invert(94%) hue-rotate(180deg);
}

/* Text layer — styles from PDF.js 5.x pdf_viewer.css. IMPORTANT: since pdf.js 5 the core TextLayer
   no longer sets inline font-size/transform on spans; it only sets CSS custom properties
   (--font-height, --scale-x, --rotate) and RELIES on the stylesheet below to turn them into the
   actual font-size and transform. Without these rules every span renders at the inherited 16px with
   no horizontal scaling — invisible-text spans far longer than the glyphs beneath them, selections
   that don't line up, and garbage double-click word capture. Keep in sync with pdf_viewer.css. */
.textLayer {
	position: absolute;
	text-align: initial;
	inset: 0;
	overflow: clip;
	opacity: 1;
	line-height: 1;
	-webkit-text-size-adjust: none;
	-moz-text-size-adjust: none;
	text-size-adjust: none;
	forced-color-adjust: none;
	transform-origin: 0 0;
	caret-color: CanvasText;
	z-index: 2;

	/* --min-font-size is overridden inline by the TextLayer core; these defaults keep the calc valid. */
	--min-font-size: 1;
	--text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
	--min-font-size-inv: calc(1 / var(--min-font-size));
}

/* Text layer rotation transforms */
.textLayer[data-main-rotation='90'] {
	transform: rotate(90deg) translateY(-100%);
}

.textLayer[data-main-rotation='180'] {
	transform: rotate(180deg) translate(-100%, -100%);
}

.textLayer[data-main-rotation='270'] {
	transform: rotate(270deg) translateX(-100%);
}

.textLayer :is(span, br) {
	color: transparent;
	position: absolute;
	white-space: pre;
	cursor: text;
	transform-origin: 0% 0%;
}

/* The sizing/scaling contract with the pdf.js 5.x TextLayer core: consume the per-span custom
   properties it emits. This is what makes the invisible text match the rendered glyphs. */
.textLayer > :not(.markedContent),
.textLayer .markedContent span:not(.markedContent) {
	z-index: 1;

	--font-height: 0;
	font-size: calc(var(--text-scale-factor) * var(--font-height));

	--scale-x: 1;
	--rotate: 0deg;
	transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}

.textLayer .markedContent {
	display: contents;
}

.textLayer span[role='img'] {
	-webkit-user-select: none;
	-moz-user-select: none;
	user-select: none;
	cursor: default;
}

/* Selection sink (see TextLayerBuilder in pdf.js): sits below the spans and, while the user drags a
   selection ('selecting' on the layer), expands over the whole page so the browser anchors the
   selection inside this layer instead of jumping to whatever element happens to be underneath. */
.textLayer .endOfContent {
	display: block;
	position: absolute;
	inset: 100% 0 0;
	z-index: 0;
	cursor: default;
	-webkit-user-select: none;
	-moz-user-select: none;
	user-select: none;
}

.textLayer.selecting .endOfContent {
	top: 0;
}

.textLayer ::-moz-selection {
	background: rgba(0, 0, 255, 0.25);
}

.textLayer ::selection {
	background: rgba(0, 0, 255, 0.25);
}

.textLayer br::-moz-selection,
.textLayer br::selection {
	background: transparent;
}

/* Search highlights */
.textLayer .highlight {
	margin: -1px;
	padding: 1px;
	background-color: rgba(255, 255, 0, 0.4);
	border-radius: 4px;
}

.textLayer .highlight.appended {
	position: initial;
}

.textLayer .highlight.selected {
	background-color: rgba(255, 128, 0, 0.6);
}

.textLayer .highlight.begin {
	border-radius: 4px 0 0 4px;
}

.textLayer .highlight.end {
	border-radius: 0 4px 4px 0;
}

.textLayer .highlight.middle {
	border-radius: 0;
}

/* Annotation Layer - for links, form widgets, popups */
.annotationLayer {
	--annotation-unfocused-field-background: url("data:image/svg+xml;charset=UTF-8,<svg width='1px' height='1px' xmlns='http://www.w3.org/2000/svg'><rect width='100%' height='100%' style='fill:rgba(0, 54, 255, 0.13);'/></svg>");
	--input-focus-border-color: Highlight;
	--input-focus-outline: 1px solid Canvas;
	--input-unfocused-border-color: transparent;
	--input-disabled-border-color: transparent;
	--input-hover-border-color: black;

	position: absolute;
	top: 0;
	left: 0;
	pointer-events: none;
	transform-origin: 0 0;
	z-index: 3;
}

.annotationLayer[data-main-rotation='90'] .norotate {
	transform: rotate(270deg) translateX(-100%);
}
.annotationLayer[data-main-rotation='180'] .norotate {
	transform: rotate(180deg) translate(-100%, -100%);
}
.annotationLayer[data-main-rotation='270'] .norotate {
	transform: rotate(90deg) translateY(-100%);
}

.annotationLayer section {
	position: absolute;
	text-align: initial;
	pointer-events: auto;
	box-sizing: border-box;
	transform-origin: 0 0;
	user-select: none;
}

/* Link annotations */
.annotationLayer .linkAnnotation > a,
.annotationLayer .buttonWidgetAnnotation.pushButton > a {
	position: absolute;
	font-size: 1em;
	top: 0;
	left: 0;
	width: 100%;
	height: 100%;
}

.annotationLayer .linkAnnotation > a:hover,
.annotationLayer .buttonWidgetAnnotation.pushButton > a:hover {
	opacity: 0.2;
	background-color: rgb(255 255 0);
	box-shadow: 0 2px 10px rgb(255 255 0);
}

.annotationLayer .linkAnnotation.hasBorder:hover {
	background-color: rgb(255 255 0 / 0.2);
}

/* Text annotations (comments/notes) */
.annotationLayer .textAnnotation img {
	position: absolute;
	cursor: pointer;
	width: 100%;
	height: 100%;
	top: 0;
	left: 0;
}

/* Form widgets */
.annotationLayer .textWidgetAnnotation input,
.annotationLayer .textWidgetAnnotation textarea,
.annotationLayer .choiceWidgetAnnotation select,
.annotationLayer .buttonWidgetAnnotation.checkBox input,
.annotationLayer .buttonWidgetAnnotation.radioButton input {
	background-image: var(--annotation-unfocused-field-background);
	border: 2px solid var(--input-unfocused-border-color);
	box-sizing: border-box;
	font: calc(9px * var(--total-scale-factor)) sans-serif;
	height: 100%;
	margin: 0;
	vertical-align: top;
	width: 100%;
}

.annotationLayer .textWidgetAnnotation input:hover,
.annotationLayer .textWidgetAnnotation textarea:hover,
.annotationLayer .choiceWidgetAnnotation select:hover,
.annotationLayer .buttonWidgetAnnotation.checkBox input:hover,
.annotationLayer .buttonWidgetAnnotation.radioButton input:hover {
	border: 2px solid var(--input-hover-border-color);
}

.annotationLayer .textWidgetAnnotation input:focus,
.annotationLayer .textWidgetAnnotation textarea:focus,
.annotationLayer .choiceWidgetAnnotation select:focus {
	background: none;
	border: 2px solid var(--input-focus-border-color);
	border-radius: 2px;
	outline: var(--input-focus-outline);
}

.annotationLayer .textWidgetAnnotation textarea {
	resize: none;
}

.annotationLayer .buttonWidgetAnnotation.radioButton input {
	border-radius: 50%;
}

.annotationLayer .buttonWidgetAnnotation.checkBox input,
.annotationLayer .buttonWidgetAnnotation.radioButton input {
	appearance: none;
}

/* Popup annotations */
.annotationLayer .popupAnnotation {
	position: absolute;
	font-size: calc(9px * var(--total-scale-factor));
	pointer-events: none;
	width: max-content;
	max-width: 45%;
	height: auto;
}

.annotationLayer .popup {
	background-color: rgb(255 255 153);
	box-shadow: 0 calc(2px * var(--total-scale-factor)) calc(5px * var(--total-scale-factor)) rgb(136 136 136);
	border-radius: calc(2px * var(--total-scale-factor));
	outline: 1.5px solid rgb(255 255 74);
	padding: calc(6px * var(--total-scale-factor));
	cursor: pointer;
	font: message-box;
	white-space: normal;
	word-wrap: break-word;
	pointer-events: auto;
}

.annotationLayer .popup > .header {
	display: inline-block;
}

.annotationLayer .popup > .header > .title {
	font-weight: bold;
}

.annotationLayer .popupContent {
	border-top: 1px solid rgb(51 51 51);
	margin-top: calc(2px * var(--total-scale-factor));
	padding-top: calc(2px * var(--total-scale-factor));
}

.annotationLayer .popupTriggerArea {
	cursor: pointer;
}
`,M=t(`<div class="pdf-renderer-host svelte-1cm04xt" role="presentation"></div>`);function N(t,g){r(g,!0);let _=f(g,`backgroundColor`,3,`#e8e8e8`),v=f(g,`pageShadow`,3,`0 2px 8px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08)`),y=f(g,`topInset`,3,0),b=f(g,`darkMode`,3,!1),x=m(),w=x._attachView(),T=w.state,{_setSrcDataForDownload:E}=x,D=e(()=>g.src??x.src),O=o(void 0),k=null,N=o(null),P=null,F=o(!1),I=null,L=null,R,z=new A({onStateChange:e=>{T.presentationMode=e},onPageChange:e=>{I?.scrollToPage(e)}}),B=0,V=Promise.resolve();function H(e){let t=++B;V=V.then(()=>W(t,e))}function U(){if(!u(N)||!P||!I||I.pagesCount===0)return null;let e=P.getBoundingClientRect();if(e.width===0)return null;let t=u(N).ownerDocument.createElement(`div`);t.style.cssText=`position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:5;`;for(let n of P.querySelectorAll(`.page`)){let r=n.getBoundingClientRect();if(r.bottom<e.top||r.top>e.bottom)continue;let i=n.cloneNode(!0);i.style.position=`absolute`,i.style.left=`${r.left-e.left}px`,i.style.top=`${r.top-e.top}px`,i.style.margin=`0`;let a=n.querySelectorAll(`canvas`);i.querySelectorAll(`canvas`).forEach((e,t)=>{a[t]&&e.getContext(`2d`)?.drawImage(a[t],0,0)}),t.appendChild(i)}return t.childElementCount?(u(N).appendChild(t),t):null}async function W(e,t){if(!P||e!==B)return;T.error=null,I||(T.loading=!0);let n=null,r=null;try{if(!await S())return;if(!I){let{PDFViewerCore:e}=await h(async()=>{let{PDFViewerCore:e}=await import(`./PDFViewerCore-Cg5NbhU1.js`);return{PDFViewerCore:e}},__vite__mapDeps([0,1,2,3,4,5,6]),import.meta.url),{FindController:t}=await h(async()=>{let{FindController:e}=await import(`./FindController-BNPSXsFX.js`);return{FindController:e}},[],import.meta.url),{EventBus:n}=await h(async()=>{let{EventBus:e}=await import(`./EventBus-Di59By14.js`);return{EventBus:e}},__vite__mapDeps([7,1]),import.meta.url),r=new n;I=new e({container:P,eventBus:r,initialScale:T.scale,initialRotation:T.rotation,topInset:y(),onPageClick:(e,t,n,r)=>g.onPageClick?.(e,t,n,r)}),L=new t(I,r),r.on(`scalechanged`,e=>{T.scale=e.scale}),r.on(`rotationchanged`,e=>{T.rotation=e.rotation}),r.on(`updateviewarea`,e=>{let t=e.location;T.currentPage=t.pageNumber}),r.on(`pagesloaded`,e=>{T.totalPages=e.pagesCount}),r.on(`updatefindmatchescount`,e=>{let t=e.matchesCount;T.searchCurrent=t.current,T.searchTotal=t.total})}let i=I,a;if(typeof t==`string`)a=t,E(null);else if(t instanceof Blob){let e=await t.arrayBuffer();E(e.slice(0)),a={data:e}}else if(t instanceof ArrayBuffer)E(t),a={data:t.slice(0)};else if(t instanceof Uint8Array)E(new Uint8Array(t).buffer.slice(0)),a={data:new Uint8Array(t)};else throw Error(`Invalid PDF source type`);let o=await C(a,P.ownerDocument);if(!o)return;r=o;let s=await o.promise;if(e!==B){r=null,o.destroy().catch(()=>{});return}let c=x.documentKey,l=c!==void 0&&c===R?i.getScrollAnchor():null;if(n=U(),await i.setDocument(s),!I){r=null,o.destroy().catch(()=>{}),n?.remove();return}if(r=null,L?.setDocument(s),z.setDocument(s),i.restoreScrollAnchor(l??{page:1,fraction:0}),n){await i.waitForVisiblePages();let e=n;requestAnimationFrame(()=>{e.style.transition=`opacity 200ms ease`,e.style.opacity=`0`}),setTimeout(()=>e.remove(),350)}R=c,T.loading=!1}catch(e){n?.remove(),r&&r.destroy().catch(()=>{});let t=e instanceof Error?e.message:`Failed to load PDF`;T.error=t,T.loading=!1,x._onerror?.(t)}}let G={zoomIn:()=>I?.zoomIn(),zoomOut:()=>I?.zoomOut(),fitWidth:()=>I?.fitWidth(),fitPage:()=>I?.fitPage(),setScale:e=>{I&&(I.scale=e)},rotateClockwise:()=>I?.rotateClockwise(),rotateCounterClockwise:()=>I?.rotateCounterClockwise(),goToPage:e=>I?.scrollToPage(e),scrollToPosition:(e,t,n,r,i)=>I?.scrollToPosition(e,t,n,r,i),search:async e=>{L&&(T.isSearching=!0,T.searchQuery=e,await L.find({query:e,highlightAll:!0,caseSensitive:!1}),T.isSearching=!1)},searchNext:()=>L?.findNext(),searchPrevious:()=>L?.findPrevious(),clearSearch:()=>{L&&(L.reset(),T.searchQuery=``,T.searchCurrent=0,T.searchTotal=0)},savePdf:async()=>{},enterPresentationMode:async()=>(z.setCurrentPage(T.currentPage),z.request()),exitPresentationMode:async()=>{await z.exit()}};p(async()=>{if(u(O)){k=u(O).attachShadow({mode:`open`});let e=document.createElement(`style`);e.textContent=j,k.appendChild(e);let t=document.createElement(`div`);t.className=`pdf-renderer-container`,c(N,t,!0),P=document.createElement(`div`),P.className=`pdf-scroll-container`,t.appendChild(P),k.appendChild(t),w.register(G),c(F,!0)}}),l(()=>{let e=u(N);if(!e)return;e.style.setProperty(`--pdf-background-color`,_()),e.style.setProperty(`--pdf-page-shadow`,v());let t=e;function n(e,n){n?t.style.setProperty(e,n):t.style.removeProperty(e)}n(`--pdf-scrollbar-track-color`,g.scrollbarTrackColor),n(`--pdf-scrollbar-thumb-color`,g.scrollbarThumbColor),n(`--pdf-scrollbar-thumb-hover-color`,g.scrollbarThumbHoverColor),n(`--pdf-scrollbar-width`,g.scrollbarWidth),n(`--pdf-scroll-inset-right`,g.scrollInsetRight),n(`--pdf-top-inset`,y()?`${y()}px`:void 0),e.classList.toggle(`pdf-custom-scrollbar`,!!(g.scrollbarTrackColor||g.scrollbarThumbColor||g.scrollbarThumbHoverColor||g.scrollbarWidth)),e.classList.toggle(`pdf-dark`,b())}),l(()=>{u(D)&&P&&u(F)&&H(u(D))}),a(()=>{w.detach(),B++,I&&=(I.destroy(),null),L=null,z.destroy()});var K=M();d(K,e=>c(O,e),()=>u(O)),i(`pointerenter`,K,()=>w.activate()),s(t,K),n()}export{C as n,N as t};