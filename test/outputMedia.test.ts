import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveOutputMedia } from '../public/ts/core/output-media.ts';
import type { AudioTrackInfo, InputHealth } from '../public/ts/types.ts';

const track = (index: number, sampleRate: number, channels: number): AudioTrackInfo => ({
    index,
    codec: 'aac',
    sampleRate,
    channels,
    profile: 'HE-AAC',
    language: null,
    title: null,
    pid: null,
});

// A 1080p50 input with a mono 44.1 kHz first track and a stereo 48 kHz second one.
const input: Pick<InputHealth, 'video' | 'audio' | 'audioTracks'> = {
    video: {
        codec: 'h264',
        profile: 'High',
        level: '4.2',
        width: 1920,
        height: 1080,
        fps: 50,
        fieldOrder: 'progressive',
    },
    audio: { codec: 'aac', sample_rate: 44100, channel: 1, profile: 'HE-AAC' },
    audioTracks: [track(0, 44100, 1), track(1, 48000, 2)],
};

const RTMP = 'rtmp://a.example/live/x';
const SRT = 'srt://a.example:9000';
const REENCODED = { codec: 'aac', profile: 'LC', channel: 2, sample_rate: 48000 };
const FIRST_TRACK = { codec: 'aac', profile: 'HE-AAC', channel: 1, sample_rate: 44100 };

describe('output media', () => {
    // src/utils/ffmpeg.ts: 'copy' copies the audio (FLV maps the first track), and a
    // chosen track is re-encoded to AAC stereo 48 kHz, on either protocol.
    test('copy audio sends the input track as it is; a chosen track is re-encoded', () => {
        const audioOf = (url: string, audioEncoding: string) =>
            deriveOutputMedia(input, { url, videoEncoding: 'copy', audioEncoding }).audio;
        assert.deepEqual(audioOf(RTMP, 'copy'), FIRST_TRACK);
        assert.deepEqual(audioOf(SRT, 'copy'), FIRST_TRACK);
        assert.deepEqual(audioOf(RTMP, '1'), REENCODED);
        assert.deepEqual(audioOf(SRT, '1'), REENCODED);
        assert.deepEqual(
            deriveOutputMedia(
                { ...input, audioTracks: [] },
                { url: RTMP, videoEncoding: 'copy', audioEncoding: 'copy' },
            ).audio,
            input.audio,
        );
        assert.equal(audioOf('', 'copy'), null);
    });

    test('copy video keeps the input video; an encode profile sets its own size', () => {
        const videoOf = (videoEncoding: string) =>
            deriveOutputMedia(input, { url: RTMP, videoEncoding, audioEncoding: 'copy' }).video;
        assert.deepEqual(videoOf('copy'), input.video);
        assert.deepEqual(videoOf('720p'), {
            codec: 'h264',
            width: 1280,
            height: 720,
            fps: 50,
            fieldOrder: 'progressive',
            profile: '',
            level: '',
        });
        assert.equal(videoOf('vertical_rotate')?.width, 406);
        assert.equal(videoOf('vertical_rotate')?.height, 720);
    });
});
