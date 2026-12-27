#import "output.h"
#import <AppKit/AppKit.h>
#import <AudioToolbox/AudioToolbox.h>
#import <IOKit/hidsystem/ev_keymap.h>
#import <IOKit/hidsystem/IOLLEvent.h>
#include <stdatomic.h>

// One serial decoder queue writes both rings. The HAL thread only drains
// published frames, ramps gain outside bit-perfect mode, and exchanges slots at EOF.
enum { Capacity = 131072, Queued = 2, Ended = 4 };
typedef struct {
    ExtAudioFileRef file;
    Format source;
    SInt64 length;
    UInt32 bits;
    double start;
    int64_t track;
    _Atomic uint64_t read, written;
    atomic_bool eof;
    _Alignas(float) unsigned char pcm[Capacity * 8];
} Slot;

typedef struct {
    Slot slots[2];
    atomic_int route; // low bit = active slot, plus Queued or Ended
    UInt32 stride;
    bool exact;
    _Atomic float target;
    float gain;
    atomic_bool invalid;
} Playback;

static void closeSlot(Slot *slot) {
    if (slot->file && ExtAudioFileDispose(slot->file)) NSLog(@"Failed to close audio file");
    slot->file = NULL;
    slot->read = slot->written = 0;
    slot->eof = false;
    slot->bits = 0;
}

static NSString *openSlot(Slot *slot, NSDictionary *track) {
    if (![track isKindOfClass:NSDictionary.class] || ![track[@"id"] isKindOfClass:NSNumber.class])
        return @"Invalid song reference.";
    NSString *path = track[@"path"];
    if (![path isKindOfClass:NSString.class] || !path.isAbsolutePath || ![@[@"flac", @"m4a", @"mp4", @"wav", @"wave", @"caf", @"aif", @"aiff", @"aifc"]
        containsObject:path.pathExtension.lowercaseString] ||
        ![[NSFileManager.defaultManager attributesOfItemAtPath:path error:nil].fileType isEqual:NSFileTypeRegular])
        return @"The local music file is missing or unsupported.";
    NSURL *url = [NSURL fileURLWithPath:path];
    slot->track = [track[@"id"] longLongValue];
    if (ExtAudioFileOpenURL((__bridge CFURLRef)url, &slot->file)) return @"Core Audio could not open this file.";
    UInt32 size = sizeof slot->source;
    if (ExtAudioFileGetProperty(slot->file, kExtAudioFileProperty_FileDataFormat, &size, &slot->source) ||
        slot->source.mSampleRate <= 0) return @"Cannot read the track format.";
    size = sizeof slot->length;
    if (ExtAudioFileGetProperty(slot->file, kExtAudioFileProperty_FileLengthFrames, &size, &slot->length) ||
        slot->length <= 0) return @"Cannot read the track length.";
    Format source = slot->source;
    if (source.mChannelsPerFrame == 2) {
        if (source.mFormatID == kAudioFormatLinearPCM && !(source.mFormatFlags & kAudioFormatFlagIsFloat))
            slot->bits = source.mBitsPerChannel;
        if (source.mFormatID == kAudioFormatAppleLossless || source.mFormatID == kAudioFormatFLAC) {
            AudioFileID file;
            SInt32 depth;
            size = sizeof file;
            if (!ExtAudioFileGetProperty(slot->file, kExtAudioFileProperty_AudioFile, &size, &file)) {
                size = sizeof depth;
                if (!AudioFileGetProperty(file, kAudioFilePropertySourceBitDepth, &size, &depth) && depth > 0)
                    slot->bits = depth;
            }
        }
    }
    return nil;
}

static NSString *prepareSlot(Slot *slot, Format format, double position) {
    format.mFormatFlags &= ~kAudioFormatFlagIsNonMixable;
    if (ExtAudioFileSetProperty(slot->file, kExtAudioFileProperty_ClientDataFormat, sizeof format, &format))
        return @"This file cannot be decoded to the selected output format.";
    SInt64 frame = llround(fmax(0, position) * slot->source.mSampleRate);
    if (frame > slot->length) frame = slot->length;
    slot->start = frame / slot->source.mSampleRate;
    if (frame && ExtAudioFileSeek(slot->file, frame)) return @"Could not seek in this file.";
    return nil;
}

static OSStatus fill(Slot *slot, UInt32 stride, UInt32 budget) {
    while (budget && !slot->eof) {
        uint64_t written = slot->written;
        UInt32 offset = written % Capacity;
        UInt32 room = Capacity - (UInt32)(written - slot->read);
        UInt32 count = MIN(MIN(room, Capacity - offset), budget);
        if (!count) break;
        AudioBufferList block = {1, {{2, count * stride, slot->pcm + offset * stride}}};
        OSStatus error = ExtAudioFileRead(slot->file, &count, &block);
        if (error) return error;
        if (!count) slot->eof = true;
        else slot->written = written + count;
        budget -= count;
    }
    return noErr;
}

static OSStatus render(AudioDeviceID device, const AudioTimeStamp *now, const AudioBufferList *in,
                       const AudioTimeStamp *inputTime, AudioBufferList *out,
                       const AudioTimeStamp *outputTime, void *context) {
    (void)device; (void)now; (void)in; (void)inputTime; (void)outputTime;
    Playback *p = context;
    if (!out->mNumberBuffers || !out->mBuffers[0].mData || out->mBuffers[0].mNumberChannels != 2 ||
        out->mBuffers[0].mDataByteSize % p->stride) {
        p->invalid = true;
        return noErr;
    }
    unsigned char *dst = out->mBuffers[0].mData;
    UInt32 remaining = out->mBuffers[0].mDataByteSize / p->stride;
    float target = p->target;
    float step = remaining ? (target - p->gain) / remaining : 0;
    while (remaining) {
        int route = p->route;
        if (route & Ended) break;
        Slot *slot = &p->slots[route & 1];
        uint64_t read = slot->read;
        UInt32 offset = read % Capacity;
        bool eof = slot->eof;
        UInt32 count = (UInt32)MIN(slot->written - read, MIN(remaining, Capacity - offset));
        if (!count) {
            if (!eof) break;
            int next = route & Queued ? (route ^ 1) & 1 : route | Ended;
            atomic_compare_exchange_strong(&p->route, &route, next);
            continue;
        }
        memcpy(dst, slot->pcm + offset * p->stride, count * p->stride);
        if (!p->exact && (p->gain != 1 || target != 1)) {
            float *samples = (float *)dst;
            for (UInt32 i = 0; i < count; ++i) {
                p->gain += step;
                samples[2*i] *= p->gain;
                samples[2*i+1] *= p->gain;
            }
        }
        slot->read = read + count;
        dst += count * p->stride;
        remaining -= count;
    }
    p->gain = target;
    return noErr;
}

// All HAL configuration, disk access, metadata and UI notifications stay off
// the render thread, including when the webview is hidden or throttled.
typedef void (*Notify)(const char *);
static Notify notify;
static Playback player;
static StudioOutput *output;
static AudioDeviceIOProcID proc;
static dispatch_source_t timer;
static NSNumber *generation;
static int current, ticks;
static BOOL matchRate;

static dispatch_queue_t worker(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("studio.playback", DISPATCH_QUEUE_SERIAL); });
    return queue;
}

static void sendEvent(NSDictionary *event) {
    NSError *error;
    NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:&error];
    if (data) notify([[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] UTF8String]);
    else NSLog(@"Invalid playback event: %@", error);
}

static void handleVolumeKey(NSInteger code) {
    NSNumber *level = output.deviceVolume;
    if (!level) return;
    if (code == NX_KEYTYPE_MUTE) {
        if (![output toggleDeviceMute]) NSLog(@"Could not mute or unmute the exclusive output");
        return;
    }
    float step = code == NX_KEYTYPE_SOUND_UP ? 1.f / 16 : -1.f / 16;
    float next = fminf(1, fmaxf(0, level.floatValue + step));
    if (next != level.floatValue && ![output changeDeviceVolume:next])
        NSLog(@"Could not adjust the exclusive output volume");
}

// Only handle keys delivered to this app while macOS has rerouted controls.
static void useLocalVolumeKeys(BOOL enable) {
    static BOOL enabled;
    if (enabled == enable) return;
    enabled = enable;
    StudioOutput *source = output;
    dispatch_async(dispatch_get_main_queue(), ^{
        static id monitor;
        if (!enable) {
            if (monitor) [NSEvent removeMonitor:monitor];
            monitor = nil;
            return;
        }
        monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskSystemDefined handler:^NSEvent *(NSEvent *event) {
            if (event.subtype != NX_SUBTYPE_AUX_CONTROL_BUTTONS || ((event.data1 >> 8) & 0xff) != NX_KEYDOWN)
                return event;
            NSInteger code = (event.data1 >> 16) & 0xffff;
            if (code != NX_KEYTYPE_SOUND_UP && code != NX_KEYTYPE_SOUND_DOWN && code != NX_KEYTYPE_MUTE)
                return event;
            if (code != NX_KEYTYPE_MUTE || !(event.data1 & 1)) dispatch_async(worker(), ^{
                if (output == source) handleVolumeKey(code);
            });
            return nil;
        }];
    });
}

static void stopStream(void) {
    if (timer) dispatch_source_cancel(timer);
    timer = nil;
    if (proc) {
        if (AudioDeviceStop(output.device, proc)) NSLog(@"Could not stop the audio device");
        if (AudioDeviceDestroyIOProcID(output.device, proc)) NSLog(@"Could not remove the audio callback");
        proc = NULL;
    }
    closeSlot(&player.slots[0]);
    closeSlot(&player.slots[1]);
}

static void stop(void) {
    stopStream();
    useLocalVolumeKeys(NO);
    [output restore];
    output = nil;
}

static void fail(NSString *error) {
    stop();
    sendEvent(@{@"generation": generation, @"error": error});
}

static void update(void) {
    int route = player.route;
    BOOL changed = current != (route & 1);
    if (changed) {
        closeSlot(&player.slots[current]);
        current = route & 1;
    }
    Slot *slot = &player.slots[current];
    NSString *error = ticks % 10 ? nil : output.validationError;
    if (player.invalid || error) {
        fail(error ?: @"The output no longer accepts stereo audio.");
        return;
    }
    if (fill(slot, player.stride, 32768)) {
        fail(@"Core Audio failed to decode this track.");
        return;
    }
    if ((route & Queued) && fill(&player.slots[1 - current], player.stride, 32768)) {
        // Never truncate the current song for a failed preload.
        NSLog(@"Could not decode the upcoming song");
        if ((atomic_fetch_and(&player.route, ~Queued) & 1) == current) closeSlot(&player.slots[1 - current]);
    }
    BOOL ended = (route & Ended) != 0;
    if (changed || ended || !(ticks % 5)) {
        double rate = output.format.mSampleRate;
        NSNumber *deviceVolume = output.deviceVolume;
        useLocalVolumeKeys(deviceVolume != nil && !ended);
        sendEvent(@{@"generation": generation, @"id": @(slot->track), @"changed": @(changed),
                    @"position": @(slot->start + slot->read / rate),
                    @"duration": @(slot->length / slot->source.mSampleRate),
                    @"started": @(slot->read > 0), @"ended": @(ended), @"rate": @(rate),
                    @"device": output.name, @"exact": @(output.exact), @"deviceVolume": deviceVolume ?: NSNull.null});
    }
    ++ticks;
    if (ended) stop();
}

static void queueNext(NSDictionary *track) {
    // Cancel an old preload before touching its file. If HAL already switched,
    // leave the new current slot alone and wait for the updated queue.
    int route = atomic_fetch_and(&player.route, ~Queued);
    if ((route & Ended) || (route & 1) != current) return;
    Slot *next = &player.slots[1 - current];
    closeSlot(next);
    if (!track) return;
    NSString *error = openSlot(next, track);
    Format format = output.format;
    if (error || (matchRate && next->source.mSampleRate != format.mSampleRate) ||
        (output.exact && !supportsExactPCM(format, format, next->source.mSampleRate, next->bits))) {
        if (error) NSLog(@"Preload failed: %@", error);
        closeSlot(next);
        return; // Normal end-of-track handling will reopen with the new rate.
    }
    error = prepareSlot(next, format, 0);
    if (error || fill(next, player.stride, 32768) || !next->written) {
        NSLog(@"Preload failed: %@", error ?: @"No playable samples");
        closeSlot(next);
        return;
    }
    atomic_fetch_or(&player.route, Queued);
}

static void start(NSDictionary *request) {
    // A scrub restarts the stream without releasing the DAC or toggling its rate.
    generation = request[@"generation"];
    BOOL seek = [request[@"action"] isEqual:@"seek"] && output;
    NSString *error = seek ? output.validationError : nil;
    if (error) return fail(error);
    if (seek) stopStream();
    else stop();
    NSDictionary *settings = request[@"settings"];
    if (![settings isKindOfClass:NSDictionary.class] ||
        ![settings[@"uid"] isKindOfClass:NSString.class] ||
        ![@[@"shared", @"exclusive", @"exact"] containsObject:settings[@"mode"]] ||
        ![settings[@"matchRate"] isKindOfClass:NSNumber.class] ||
        ![request[@"position"] isKindOfClass:NSNumber.class] ||
        ![request[@"gain"] isKindOfClass:NSNumber.class])
        return fail(@"Invalid audio settings.");
    Slot *slot = &player.slots[0];
    error = openSlot(slot, request[@"track"]);
    if (error) return fail(error);
    float gain = [request[@"gain"] floatValue];
    if (!isfinite(gain) || gain < 0 || gain > 1 || ([settings[@"mode"] isEqual:@"exact"] && gain != 1))
        return fail(@"Bit-perfect playback requires 100% player volume.");
    if (!seek) {
        output = [StudioOutput new];
        error = [output configure:settings rate:slot->source.mSampleRate bits:slot->bits];
        if (error) return fail(error);
        matchRate = output.exact || [settings[@"matchRate"] boolValue];
    } else if ((matchRate && output.format.mSampleRate != slot->source.mSampleRate) ||
               (output.exact && !supportsExactPCM(output.format, output.format, slot->source.mSampleRate, slot->bits))) {
        return fail(@"The song format changed. Restart playback.");
    }
    player.stride = output.format.mBytesPerFrame;
    player.gain = player.target = gain;
    player.exact = output.exact;
    player.invalid = false;
    player.route = current = ticks = 0;
    error = prepareSlot(slot, output.format, [request[@"position"] doubleValue]);
    if (error) return fail(error);
    if (fill(slot, player.stride, 32768)) return fail(@"Core Audio failed to read this song.");
    if (request[@"next"]) queueNext(request[@"next"]);
    if (AudioDeviceCreateIOProcID(output.device, render, &player, &proc) || AudioDeviceStart(output.device, proc))
        return fail(@"Unable to start the selected audio output.");
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, worker());
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 20 * NSEC_PER_MSEC, 2 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{ update(); });
    dispatch_resume(timer);
}

void studio_audio_command(Notify callback, const char *json) {
    NSData *data = [@(json) dataUsingEncoding:NSUTF8StringEncoding];
    dispatch_async(worker(), ^{
        notify = callback;
        NSError *error;
        NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:&error];
        if (![request isKindOfClass:NSDictionary.class]) {
            NSLog(@"Invalid audio request: %@", error);
            return;
        }
        NSString *action = request[@"action"];
        if ([action isEqual:@"devices"]) sendEvent(@{@"devices": StudioOutput.devices});
        else if ([action isEqual:@"stop"]) stop();
        else if (![request[@"generation"] isKindOfClass:NSNumber.class]) NSLog(@"Missing playback generation");
        else if ([action isEqual:@"start"] || [action isEqual:@"seek"]) start(request);
        else if (output && [generation isEqual:request[@"generation"]]) {
            if ([action isEqual:@"next"]) queueNext(request[@"next"]);
            else if ([action isEqual:@"deviceVolume"] && [request[@"level"] isKindOfClass:NSNumber.class]) {
                if (![output changeDeviceVolume:[request[@"level"] floatValue]])
                    NSLog(@"Could not adjust the exclusive output volume");
            } else if ([action isEqual:@"volume"] && [request[@"gain"] isKindOfClass:NSNumber.class]) {
                float gain = [request[@"gain"] floatValue];
                if (output.exact && gain != 1) fail(@"Bit-perfect playback paused because volume changed.");
                else if (gain >= 0 && gain <= 1) player.target = gain;
            }
        }
    });
}

void studio_audio_shutdown(void) {
    dispatch_sync(worker(), ^{ stop(); });
}
