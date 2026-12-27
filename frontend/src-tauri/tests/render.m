// Exercise the same decoder and real-time callback without an audio device.
#import "../src/playback.m"
#include <assert.h>

int main(int argc, char **argv) {
    @autoreleasepool {
        assert(argc == 4);
        bool shared = strcmp(argv[1], "shared") == 0;
        bool floating = shared || argv[1][0] == 'f';
        UInt32 bits = shared ? 32 : atoi(argv[1] + floating);
        UInt32 stride = floating ? 8 : bits / 4;
        Format format = {44100, kAudioFormatLinearPCM, kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
                         stride, 1, stride, 2, bits, 0};
        assert(supportsExactPCM(format, format, 44100, bits));
        assert(!supportsExactPCM(format, format, 48000, bits));
        assert(!supportsExactPCM(format, format, 44100, bits + 8));
        assert(!supportsExactPCM(format, format, 44100, 0));
        if (floating) {
            format.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
            format.mBitsPerChannel = 32;
            if (shared) format.mSampleRate = 48000;
            assert(supportsExactPCM(format, format, format.mSampleRate, 24));
            assert(!supportsExactPCM(format, format, format.mSampleRate, 32));
            assert(!supportsExactPCM(format, format, 96000, 16));
        }
        player.stride = stride;
        player.exact = !shared;
        player.gain = player.target = shared ? 0.5 : 1;
        for (int i = 0; i < 2; ++i) {
            Slot *slot = &player.slots[i];
            assert(!openSlot(slot, @{@"path": @(argv[2+i]), @"id": @(i+1)}));
            if (!shared) assert(slot->bits == bits);
            assert(!prepareSlot(slot, format, i || shared ? 0 : 137.0 / format.mSampleRate));
            assert(!fill(slot, stride, 32768));
        }
        player.route = Queued;
        for (int i = 0; i < 1000 && !(player.route & Ended); ++i) {
            UInt32 frames = 511;
            _Alignas(float) unsigned char buffer[511 * 8] = {0};
            AudioBufferList out = {1, {{2, frames * stride, buffer}}};
            uint64_t before = player.slots[0].read + player.slots[1].read;
            render(0, NULL, NULL, NULL, &out, NULL, &player);
            uint64_t consumed = player.slots[0].read + player.slots[1].read - before;
            assert(consumed == frames || (player.route & Ended));
            assert(fwrite(buffer, stride, consumed, stdout) == consumed);
            assert(!fill(&player.slots[player.route & 1], stride, 4096));
        }
        assert(player.route == (1 | Ended));
        stop();
    }
}
