const twgl = require('twgl.js');

const Skin = require('./Skin');
const {loadSvgString, serializeSvgToString} = require('@turbowarp/scratch-svg-renderer');
const ShaderManager = require('./ShaderManager');

/**
 * All scaled renderings of the SVG are stored in an array. The 1.0 scale of
 * the SVG is stored at the 8th index. The smallest possible 1 / 256 scale
 * rendering is stored at the 0th index.
 * @const {number}
 */
const INDEX_OFFSET = 8;

/*
 * 造型栅格化延后：打开作品时不再给每张 SVG 赋 img.src（浏览器要为每个造型解析一整份文档），
 * 只有真的要画它时才开始。一次最多放两张进浏览器，其余按帧排队；没人穿的造型在空闲时慢慢补。
 */
let lazyRasterizationEnabled = false;

const RASTER_PER_FRAME = 2;
const rasterQueue = [];
let rasterDrawnAhead = 0;
let rasterPumping = false;

const _requestAnimationFrame = typeof requestAnimationFrame === 'function' ?
    requestAnimationFrame :
    (fn => setTimeout(fn, 1000 / 60));

let rasterFrameId = null;

const dropFromRasterQueue = skin => {
    const index = rasterQueue.indexOf(skin);
    if (index === -1) return;
    rasterQueue.splice(index, 1);
    if (index < rasterDrawnAhead) rasterDrawnAhead--;
    if (rasterDrawnAhead < 0) rasterDrawnAhead = 0;
};

const pumpRaster = () => {
    rasterFrameId = null;
    rasterDrawnAhead = Math.min(rasterDrawnAhead, rasterQueue.length);
    for (let i = 0; i < RASTER_PER_FRAME && rasterQueue.length > 0; i++) {
        const skin = rasterQueue.shift();
        if (rasterDrawnAhead > 0) rasterDrawnAhead--;
        skin._startImage();
    }
    if (rasterQueue.length > 0) {
        rasterPumping = true;
        rasterFrameId = _requestAnimationFrame(pumpRaster);
    } else {
        rasterPumping = false;
    }
};

const scheduleRaster = () => {
    if (rasterPumping || rasterFrameId !== null || rasterQueue.length === 0) return;
    rasterPumping = true;
    rasterFrameId = _requestAnimationFrame(pumpRaster);
};

const IDLE_START_MS = 1500;
const IDLE_GAP_MS = 200;
const idleQueue = [];
let idleTimer = null;
let idleGeneration = 0;

const requestIdle = typeof requestIdleCallback === 'function' ?
    fn => requestIdleCallback(fn) :
    (fn => setTimeout(() => fn({timeRemaining: () => 16}), 50));

const runIdle = generation => {
    idleTimer = null;
    if (generation !== idleGeneration || idleQueue.length === 0) return;
    if (rasterQueue.length > 0) {
        idleTimer = setTimeout(runIdle, IDLE_GAP_MS, generation);
        return;
    }
    requestIdle(() => {
        if (generation !== idleGeneration || idleQueue.length === 0) return;
        const skin = idleQueue.shift();
        if (!skin || skin._imageRequested || !skin._pending) {
            idleTimer = setTimeout(runIdle, 0, generation);
            return;
        }
        skin._startImage();
        const wait = () => {
            if (generation !== idleGeneration) return;
            if (skin._svgImageLoaded || !skin._imageRequested) {
                idleTimer = setTimeout(runIdle, IDLE_GAP_MS, generation);
            } else {
                setTimeout(wait, 50);
            }
        };
        setTimeout(wait, 50);
    });
};

const queueIdlePreload = skin => {
    idleQueue.push(skin);
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleGeneration++;
    const generation = idleGeneration;
    idleTimer = setTimeout(runIdle, IDLE_START_MS, generation);
};

const flushPendingImages = () => {
    if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
    idleGeneration++;
    if (rasterFrameId !== null) {
        _cancelAnimationFrame(rasterFrameId);
        rasterFrameId = null;
    }
    rasterPumping = false;
    rasterDrawnAhead = 0;
    const waiting = rasterQueue.splice(0, rasterQueue.length).concat(idleQueue.splice(0, idleQueue.length));
    for (let i = 0; i < waiting.length; i++) {
        waiting[i]._startImage();
    }
};

class SVGSkin extends Skin {
    /**
     * Turn deferred SVG rasterization on or off. Off restores the original
     * behaviour: every setSVG hands the image to the browser immediately.
     * @param {boolean} enabled Whether lazy rasterization is allowed.
     */
    static setLazyRasterizationEnabled (enabled) {
        const next = !!enabled;
        if (lazyRasterizationEnabled === next) return;
        lazyRasterizationEnabled = next;
        if (!next) flushPendingImages();
    }

    /**
     * Create a new SVG skin.
     * @param {!int} id - The ID for this Skin.
     * @param {!RenderWebGL} renderer - The renderer which will use this skin.
     * @constructor
     * @extends Skin
     */
    constructor (id, renderer) {
        super(id, renderer);

        /** @type {HTMLImageElement} */
        this._svgImage = document.createElement('img');

        /** @type {boolean} */
        this._svgImageLoaded = false;

        /** @type {?object} Data kept until something actually wants to draw this skin. */
        this._pending = null;

        /** @type {boolean} */
        this._imageRequested = false;

        /** @type {boolean} */
        this._imageQueued = false;

        /** @type {boolean} */
        this._imageDrawnQueued = false;

        /** @type {number} Guards against an old image load finishing after setSVG. */
        this._svgLoadId = 0;

        /** @type {Array<number>} */
        this._size = [0, 0];

        /** @type {HTMLCanvasElement} */
        this._canvas = document.createElement('canvas');

        /** @type {CanvasRenderingContext2D} */
        this._context = this._canvas.getContext('2d');

        /** @type {Array<WebGLTexture>} */
        this._scaledMIPs = [];

        /** @type {number} */
        this._largestMIPScale = 0;

        /**
        * Ratio of the size of the SVG and the max size of the WebGL texture
        * @type {Number}
        */
        this._maxTextureScale = 1;
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        this._svgLoadId++;
        this._svgImage.onload = null;
        this._svgImage.onerror = null;
        this._pending = null;
        this._imageRequested = false;
        if (this._imageQueued) dropFromRasterQueue(this);
        const idleIndex = idleQueue.indexOf(this);
        if (idleIndex !== -1) idleQueue.splice(idleIndex, 1);
        this._imageQueued = false;
        this.resetMIPs();
        super.dispose();
    }

    /**
     * @return {Array<number>} the natural size, in Scratch units, of this skin.
     */
    get size () {
        return [this._size[0], this._size[1]];
    }

    useNearest (scale, drawable) {
        // If the effect bits for mosaic, pixelate, whirl, or fisheye are set, use linear
        if ((drawable.enabledEffects & (
            ShaderManager.EFFECT_INFO.fisheye.mask |
            ShaderManager.EFFECT_INFO.whirl.mask |
            ShaderManager.EFFECT_INFO.pixelate.mask |
            ShaderManager.EFFECT_INFO.mosaic.mask
        )) !== 0) {
            return false;
        }

        // We can't use nearest neighbor unless we are a multiple of 90 rotation
        if (drawable._direction % 90 !== 0) {
            return false;
        }

        // Because SVG skins' bounding boxes are currently not pixel-aligned, the idea here is to hide blurriness
        // by using nearest-neighbor scaling if one screen-space pixel is "close enough" to one texture pixel.
        // If the scale of the skin is very close to 100 (0.99999 variance is okay I guess)
        // TODO: Make this check more precise. We should use nearest if there's less than one pixel's difference
        // between the screen-space and texture-space sizes of the skin. Mipmaps make this harder because there are
        // multiple textures (and hence multiple texture spaces) and we need to know which one to choose.
        if (Math.abs(scale[0]) > 99 && Math.abs(scale[0]) < 101 &&
            Math.abs(scale[1]) > 99 && Math.abs(scale[1]) < 101) {
            return true;
        }
        return false;
    }

    /**
     * Create a MIP for a given scale.
     * @param {number} scale - The relative size of the MIP
     * @return {SVGMIP} An object that handles creating and updating SVG textures.
     */
    createMIP (scale) {
        const isLargestMIP = this._largestMIPScale < scale;
        // TW: Silhouette will lazily read image data from our <canvas>. However, this canvas is shared
        // between the Skin and Silhouette so changing it here can mess up Silhouette. To prevent that,
        // we will force the silhouette to synchronously read the image data before we mutate the
        // canvas, unless the new MIP is the largest MIP, in which case doing so is unnecessary as we
        // will update the silhouette later anyways.
        if (!isLargestMIP) {
            this._silhouette.unlazy();
        }

        const [width, height] = this._size;
        this._canvas.width = width * scale;
        this._canvas.height = height * scale;
        if (
            this._canvas.width <= 0 ||
            this._canvas.height <= 0 ||
            // Even if the canvas at the current scale has a nonzero size, the image's dimensions are floored
            // pre-scaling; e.g. if an image has a width of 0.4 and is being rendered at 3x scale, the canvas will have
            // a width of 1, but the image's width will be rounded down to 0 on some browsers (Firefox) prior to being
            // drawn at that scale, resulting in an IndexSizeError if we attempt to draw it.
            this._svgImage.naturalWidth <= 0 ||
            this._svgImage.naturalHeight <= 0
        ) return super.getTexture();
        this._context.clearRect(0, 0, this._canvas.width, this._canvas.height);
        this._context.setTransform(scale, 0, 0, scale, 0, 0);
        this._context.drawImage(this._svgImage, 0, 0);

        // TW: Reading image data from <canvas> is very slow and causes animations to stutter,
        // so we just use the canvas directly instead.
        const textureData = this._canvas;

        const textureOptions = {
            auto: false,
            wrap: this._renderer.gl.CLAMP_TO_EDGE,
            src: textureData,
            premultiplyAlpha: true
        };

        const mip = twgl.createTexture(this._renderer.gl, textureOptions);

        // Check if this is the largest MIP created so far. Currently, silhouettes only get scaled up.
        if (isLargestMIP) {
            this._silhouette.update(textureData);
            this._largestMIPScale = scale;
        }

        return mip;
    }

    updateSilhouette (scale = [100, 100]) {
        // Ensure a silhouette exists.
        this.getTexture(scale);
        this._silhouette.unlazy();
    }

    /**
     * @param {Array<number>} scale - The scaling factors to be used, each in the [0,100] range.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given scale.
     */
    getTexture (scale) {
        if (!this._svgImageLoaded) {
            if (lazyRasterizationEnabled) this._ensureImage(true);
            return super.getTexture();
        }

        // The texture only ever gets uniform scale. Take the larger of the two axes.
        const scaleMax = scale ? Math.max(Math.abs(scale[0]), Math.abs(scale[1])) : 100;
        const requestedScale = Math.min(scaleMax / 100, this._maxTextureScale);

        // Math.ceil(Math.log2(scale)) means we use the "1x" texture at (0.5, 1] scale,
        // the "2x" texture at (1, 2] scale, the "4x" texture at (2, 4] scale, etc.
        // This means that one texture pixel will always be between 0.5x and 1x the size of one rendered pixel,
        // but never bigger than one rendered pixel--this prevents blurriness from blowing up the texture too much.
        const mipLevel = Math.max(Math.ceil(Math.log2(requestedScale)) + INDEX_OFFSET, 0);
        // Can't use bitwise stuff here because we need to handle negative exponents
        const mipScale = Math.pow(2, mipLevel - INDEX_OFFSET);

        if (this._svgImageLoaded && !this._scaledMIPs[mipLevel]) {
            this._scaledMIPs[mipLevel] = this.createMIP(mipScale);
        }

        return this._scaledMIPs[mipLevel] || super.getTexture();
    }

    /**
     * Do a hard reset of the existing MIPs by deleting them.
     */
    resetMIPs () {
        this._scaledMIPs.forEach(oldMIP => this._renderer.gl.deleteTexture(oldMIP));
        this._scaledMIPs.length = 0;
        this._largestMIPScale = 0;
    }

    /**
     * Set the contents of this skin to a snapshot of the provided SVG data.
     * @param {string} svgData - new SVG to use.
     * @param {Array<number>} [rotationCenter] - Optional rotation center for the SVG. If not supplied, it will be
     * calculated from the bounding box
     * @fires Skin.event:WasAltered
     */
    setSVG (svgData, rotationCenter) {
        const svgTag = loadSvgString(svgData);
        const svgText = serializeSvgToString(svgTag, this._renderer.customFonts);
        const {x, y, width, height} = svgTag.viewBox.baseVal;

        this._svgLoadId++;
        this._svgImage.onload = null;
        this._svgImage.onerror = null;
        this._svgImageLoaded = false;
        this._imageRequested = false;
        if (this._imageQueued) dropFromRasterQueue(this);
        this._imageQueued = false;
        this._imageDrawnQueued = false;

        // The VM reads size and rotation center straight after setSVG; both come from the viewBox
        // without decoding anything.
        this._size[0] = width;
        this._size[1] = height;
        const centre = typeof rotationCenter === 'undefined' ? this.calculateRotationCenter() : rotationCenter;
        // Compensate for viewbox offset.
        // See https://github.com/LLK/scratch-render/pull/90.
        this._rotationCenter[0] = centre[0] - x;
        this._rotationCenter[1] = centre[1] - y;

        this._pending = {svgText, x, y, width, height, rotationCenter};
        if (lazyRasterizationEnabled) {
            queueIdlePreload(this);
        } else {
            this._startImage();
        }
    }

    /**
     * Ask for the picture behind this skin. Nothing waits for it: the skin draws empty until it arrives.
     * @param {boolean} drawn True when a frame is trying to draw it, which moves it to the front of the queue.
     * @private
     */
    _ensureImage (drawn) {
        if (this._svgImageLoaded || this._imageRequested || !this._pending) return;
        if (this._imageQueued) {
            if (drawn && !this._imageDrawnQueued) {
                this._imageDrawnQueued = true;
                const at = rasterQueue.indexOf(this);
                if (at > rasterDrawnAhead) {
                    rasterQueue.splice(at, 1);
                    rasterQueue.splice(rasterDrawnAhead, 0, this);
                    rasterDrawnAhead++;
                }
            }
            return;
        }
        this._imageQueued = true;
        if (drawn) {
            this._imageDrawnQueued = true;
            rasterQueue.splice(rasterDrawnAhead, 0, this);
            rasterDrawnAhead++;
        } else {
            rasterQueue.push(this);
        }
        scheduleRaster();
    }

    /**
     * Hand the SVG to the browser. At most RASTER_PER_FRAME skins reach this in one frame.
     * @private
     */
    _startImage () {
        if (this._imageRequested || this._svgImageLoaded || !this._pending) return;
        this._imageQueued = false;
        this._imageDrawnQueued = false;
        const loadId = ++this._svgLoadId;
        const pending = this._pending;
        this._imageRequested = true;

        const finish = () => {
            if (loadId !== this._svgLoadId) return;
            this._svgImage.onload = null;
            this._svgImage.onerror = null;
            this._imageRequested = false;
            if (pending.width === 0 || pending.height === 0) {
                this._pending = null;
                this._svgImageLoaded = true;
                super.setEmptyImageData();
                return;
            }

            const maxDimension = Math.ceil(Math.max(pending.width, pending.height));
            const rendererMax = this._renderer.maxTextureDimension;
            let testScale = 2;
            for (testScale; maxDimension * testScale <= rendererMax; testScale *= 2) {
                this._maxTextureScale = testScale;
            }

            this.resetMIPs();
            this._pending = null;
            this._svgImageLoaded = true;
            this.emitWasAltered();
        };

        this._svgImage.onload = finish;
        this._svgImage.onerror = finish;
        this._svgImage.src = `data:image/svg+xml;utf8,${encodeURIComponent(pending.svgText)}`;
    }

}

module.exports = SVGSkin;
