require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

// API config (set in .env locally, or in Vercel > Settings > Environment Variables)
const API_BASE_URL = (process.env.API_BASE_URL || 'https://ivoid.web.id').replace(/\/+$/, '');
const API_TIMEOUT_MS = 12000;

// CORS: empty = same-origin only (no CORS headers). Comma-separated list to allow other origins.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

// Cache
const CACHE_TTL_MS = (parseInt(process.env.CACHE_TTL_SECONDS, 10) || 300) * 1000;
const CACHE_MAX_ENTRIES = 500;
const cache = new Map();

function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expires < Date.now()) {
        cache.delete(key);
        return null;
    }
    return hit.value;
}

function cacheSet(key, value) {
    if (cache.size >= CACHE_MAX_ENTRIES) {
        cache.delete(cache.keys().next().value); // drop oldest
    }
    cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
}

// Middleware
if (ALLOWED_ORIGINS.length > 0) {
    app.use(cors({ origin: ALLOWED_ORIGINS }));
}
app.use(express.json());

// Strict TikTok URL validation: parse the URL, check the exact hostname, then the path
const TIKTOK_HOSTS = new Set([
    'tiktok.com',
    'www.tiktok.com',
    'm.tiktok.com',
    'vm.tiktok.com',
    'vt.tiktok.com'
]);

const TIKTOK_PATHS = [
    /^\/@[\w.-]+\/(video|photo)\/\d+\/?$/,
    /^\/t\/[\w-]+\/?$/,
    /^\/v\/\d+(\.html)?\/?$/,
    /^\/[\w-]+\/?$/ // short links on vm./vt.
];

function isValidTikTokUrl(input) {
    if (typeof input !== 'string' || input.length > 300) return false;

    let u;
    try {
        u = new URL(input.trim());
    } catch {
        return false;
    }

    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;

    const host = u.hostname.toLowerCase();
    if (!TIKTOK_HOSTS.has(host)) return false;

    const isShortHost = host === 'vm.tiktok.com' || host === 'vt.tiktok.com';
    const paths = isShortHost ? TIKTOK_PATHS : TIKTOK_PATHS.slice(0, 3);
    return paths.some(re => re.test(u.pathname));
}

// Upstream APIs: /api/tiktok is primary, /api/tiktokv2 is the fallback
const isHttps = v => typeof v === 'string' && v.startsWith('https://');

async function callApi(path, url) {
    const { data } = await axios.get(`${API_BASE_URL}${path}?url=${encodeURIComponent(url)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
        timeout: API_TIMEOUT_MS
    });
    if (!data || !data.status || !data.result) throw new Error(`${path}: no result`);
    return data.result;
}

function parsePrimary(r) {
    const images = (r.media?.images || []).filter(isHttps);
    const isPhoto = r.type === 'image' || images.length > 0;
    const videoSD = [r.media?.video, r.media?.video_hd].find(isHttps) || null;
    const videoHD = [r.media?.video_hd, r.media?.video].find(isHttps) || null;
    if (isPhoto ? !images.length : !videoHD) throw new Error('/api/tiktok: no media');

    return {
        type: isPhoto ? 'image' : 'video',
        title: r.title?.trim() || 'TikTok Video',
        author: null, // the API only gives the music author, not the poster
        videoUrl: isPhoto ? null : videoHD,
        videoUrlSD: isPhoto ? null : videoSD,
        previewUrl: isPhoto ? null : videoSD,
        audioUrl: isHttps(r.music?.url) ? r.music.url : null,
        thumbnail: null,
        images: isPhoto ? images : null
    };
}

function parseFallback(r) {
    const list = (r.downloads || []).filter(d => isHttps(d.url));
    const videos = list.filter(d => d.type === 'video')
        .sort((a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0));
    const audio = list.find(d => d.type === 'audio');
    // v2 says type "video" even for photo posts and returns no slides
    const isPhoto = !videos.length && String(r.thumbnail).includes('photomode');
    if (!videos.length && !(isPhoto && audio)) throw new Error('/api/tiktokv2: no media');

    // A direct TikTok CDN link plays in <video>; snapcdn links are download links
    const direct = videos.find(d => !d.url.includes('snapcdn'));
    const hd = videos[0]?.url || null;
    const sd = direct?.url || videos[videos.length - 1]?.url || null;

    return {
        type: isPhoto ? 'image' : 'video',
        title: r.title?.trim() || 'TikTok Video',
        author: null,
        videoUrl: hd,
        videoUrlSD: sd,
        previewUrl: sd,
        audioUrl: audio?.url || null,
        thumbnail: r.thumbnail || null,
        images: isPhoto ? [] : null,
        notice: isPhoto ? 'Slides are unavailable right now, only the audio. Please try again later.' : undefined
    };
}

async function fetchTikTok(url) {
    try {
        return parsePrimary(await callApi('/api/tiktok', url));
    } catch (error) {
        console.warn('Primary API failed, using fallback:', error.message);
        return parseFallback(await callApi('/api/tiktokv2', url));
    }
}

// Main download endpoint
app.get('/api/tiktok', async (req, res) => {
    try {
        const { url } = req.query;

        if (!url) {
            return res.status(400).json({
                success: false,
                message: 'URL parameter is required'
            });
        }

        if (!isValidTikTokUrl(url)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid TikTok URL'
            });
        }

        const cacheKey = url.trim();
        const cached = cacheGet(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        console.log('Processing URL:', url);

        const payload = { success: true, data: await fetchTikTok(cacheKey) };

        if (!payload.data.notice) cacheSet(cacheKey, payload); // don't cache partial results
        return res.json(payload);

    } catch (error) {
        console.error('API Error:', error.response?.data?.message || error.message);
        
        if (error.code === 'ECONNABORTED') {
            return res.status(408).json({
                success: false,
                message: 'Request timeout. Please try again.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Failed to process video. Please try again later.'
        });
    }
});

// Health check endpoint
app.get('/health', (req, res) => {
    res.json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
    });
});

// 404 handler
app.use('*', (req, res) => {
    res.status(404).json({
        success: false,
        message: 'Endpoint not found'
    });
});

// Error handler
app.use((error, req, res, next) => {
    console.error('Unhandled error:', error);
    res.status(500).json({
        success: false,
        message: 'Internal server error'
    });
});

// Start server (only when run directly; Vercel imports the app as a serverless function)
if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`TikTok Downloader API running on port ${PORT}`);
        console.log(`Health check: http://localhost:${PORT}/health`);
        console.log(`Download endpoint: http://localhost:${PORT}/api/tiktok?url=<tiktok_url>`);
    });
}

module.exports = app;
