#import "output.h"
#import <AudioToolbox/AudioHardwareService.h>
#include <unistd.h>

static BOOL readValue(AudioObjectID object, AudioObjectPropertySelector selector,
                      AudioObjectPropertyScope scope, UInt32 element, void *value, UInt32 size) {
    AudioObjectPropertyAddress address = {selector, scope, element};
    UInt32 actual = size;
    return !AudioObjectGetPropertyData(object, &address, 0, NULL, &actual, value) && actual == size;
}

#define GET(object, selector, value) readValue(object, selector, kAudioObjectPropertyScopeGlobal, 0, &(value), sizeof(value))

static BOOL writeScoped(AudioObjectID object, AudioObjectPropertySelector selector,
                        AudioObjectPropertyScope scope, void *value, UInt32 size) {
    AudioObjectPropertyAddress address = {selector, scope, 0};
    OSStatus status = AudioObjectSetPropertyData(object, &address, 0, NULL, size, value);
    if (status) NSLog(@"Could not set audio property %u on %u (%d)", selector, object, status);
    return status == noErr;
}

static BOOL writeValue(AudioObjectID object, AudioObjectPropertySelector selector, void *value, UInt32 size) {
    return writeScoped(object, selector, kAudioObjectPropertyScopeGlobal, value, size);
}

static NSData *values(AudioObjectID object, AudioObjectPropertySelector selector, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress address = {selector, scope, 0};
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(object, &address, 0, NULL, &size) || !size) return nil;
    NSMutableData *data = [NSMutableData dataWithLength:size];
    if (AudioObjectGetPropertyData(object, &address, 0, NULL, &size, data.mutableBytes)) return nil;
    data.length = size;
    return data;
}

static NSString *textProperty(AudioObjectID device, AudioObjectPropertySelector selector) {
    CFStringRef value = NULL;
    return GET(device, selector, value) ? CFBridgingRelease(value) : nil;
}

static AudioStreamID outputStream(AudioDeviceID device) {
    NSData *streams = values(device, kAudioDevicePropertyStreams, kAudioDevicePropertyScopeOutput);
    AudioStreamID first = 0;
    if (streams.length >= sizeof first) [streams getBytes:&first length:sizeof first];
    return first;
}

static AudioDeviceID systemDevice(void) {
    AudioDeviceID device = 0;
    GET(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, device);
    return device;
}

static BOOL unityVolume(AudioDeviceID device) {
    // Fixed-output DACs have no volume control. Never raise a device's gain.
    for (UInt32 channel = 0; channel <= 2; ++channel) {
        AudioObjectPropertyAddress addr = {kAudioDevicePropertyVolumeDecibels, kAudioDevicePropertyScopeOutput, channel};
        Float32 db = 0;
        if (AudioObjectHasProperty(device, &addr)) {
            if (!readValue(device, addr.mSelector, addr.mScope, channel, &db, sizeof db) || db != 0) return NO;
        } else {
            addr.mSelector = kAudioDevicePropertyVolumeScalar;
            Float32 level = 0;
            if (AudioObjectHasProperty(device, &addr) &&
                (!readValue(device, addr.mSelector, addr.mScope, channel, &level, sizeof level) || level != 1)) return NO;
        }
        addr.mSelector = kAudioDevicePropertyMute;
        UInt32 mute = 0;
        if (AudioObjectHasProperty(device, &addr) &&
            (!readValue(device, addr.mSelector, addr.mScope, channel, &mute, sizeof mute) || mute)) return NO;
    }
    return YES;
}

static BOOL samePCM(Format a, Format b) {
    return a.mFormatID == kAudioFormatLinearPCM && b.mFormatID == a.mFormatID &&
        a.mSampleRate == b.mSampleRate && a.mChannelsPerFrame == b.mChannelsPerFrame &&
        a.mBitsPerChannel == b.mBitsPerChannel && a.mBytesPerFrame == b.mBytesPerFrame &&
        ((a.mFormatFlags ^ b.mFormatFlags) & ~kAudioFormatFlagIsNonMixable) == 0;
}

BOOL supportsExactPCM(Format physical, Format client, double rate, UInt32 bits) {
    if (!bits || physical.mSampleRate != rate || physical.mChannelsPerFrame != 2 ||
        (physical.mFormatFlags & kAudioFormatFlagIsNonInterleaved) || !samePCM(physical, client)) return NO;
    if (physical.mFormatFlags & kAudioFormatFlagIsFloat) {
        // A normalized 16/24-bit integer sample is exactly representable in Float32.
        return bits <= 24 && physical.mBitsPerChannel == 32 && physical.mBytesPerFrame == 8 &&
            !(physical.mFormatFlags & (kAudioFormatFlagIsBigEndian | kAudioFormatFlagIsSignedInteger));
    }
    return (physical.mFormatFlags & kAudioFormatFlagIsSignedInteger) &&
        physical.mBitsPerChannel >= bits && physical.mBytesPerFrame <= 8 &&
        physical.mBytesPerFrame * 4 >= physical.mBitsPerChannel;
}

@implementation StudioOutput {
    AudioStreamID _stream;
    BOOL _hogged, _followDefault, _changedRate, _changedFormat;
    Boolean _adjustable;
    double _originalRate;
    Format _originalFormat;
}

+ (NSArray *)devices {
    NSData *ids = values(kAudioObjectSystemObject, kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal);
    NSMutableArray *outputs = [NSMutableArray array];
    const AudioDeviceID *list = ids.bytes;
    for (NSUInteger i = 0; i < ids.length / sizeof(*list); ++i) {
        AudioDeviceID device = list[i];
        if (!outputStream(device)) continue;
        NSString *uid = textProperty(device, kAudioDevicePropertyDeviceUID);
        NSString *name = textProperty(device, kAudioObjectPropertyName);
        double rate;
        if (name && uid && GET(device, kAudioDevicePropertyNominalSampleRate, rate)) {
            [outputs addObject:@{@"id": @(device), @"uid": uid, @"name": name, @"rate": @(rate)}];
        }
    }
    return outputs;
}

- (BOOL)setRate:(double)rate {
    if (!writeValue(_device, kAudioDevicePropertyNominalSampleRate, &rate, sizeof rate)) return NO;
    for (int i = 0; i < 100; ++i) {
        double actual;
        Format current;
        if (GET(_device, kAudioDevicePropertyNominalSampleRate, actual) && actual == rate &&
            GET(_stream, kAudioStreamPropertyVirtualFormat, current) && current.mSampleRate == rate) return YES;
        usleep(10000);
    }
    return NO;
}

- (BOOL)setPhysical:(Format)format {
    if (!writeValue(_stream, kAudioStreamPropertyPhysicalFormat, &format, sizeof format)) return NO;
    for (int i = 0; i < 100; ++i) {
        Format actual;
        if (GET(_stream, kAudioStreamPropertyPhysicalFormat, actual) && samePCM(actual, format) &&
            actual.mFormatFlags == format.mFormatFlags) return YES;
        usleep(10000);
    }
    return NO;
}

- (BOOL)selectExactPCM:(double)rate bits:(UInt32)bits {
    if (!bits || !GET(_stream, kAudioStreamPropertyPhysicalFormat, _originalFormat)) return NO;
    if (supportsExactPCM(_originalFormat, _format, rate, bits)) return YES;
    NSData *available = values(_stream, kAudioStreamPropertyAvailablePhysicalFormats, kAudioObjectPropertyScopeGlobal);
    const AudioStreamRangedDescription *list = available.bytes;
    for (NSUInteger i = 0; i < available.length / sizeof(*list); ++i) {
        Format candidate = list[i].mFormat;
        AudioValueRange range = list[i].mSampleRateRange;
        if (rate < range.mMinimum || rate > range.mMaximum) continue;
        candidate.mSampleRate = rate;
        if (!(candidate.mFormatFlags & kAudioFormatFlagIsNonMixable) ||
            !supportsExactPCM(candidate, candidate, rate, bits)) continue;
        _changedFormat = YES;
        if (![self setPhysical:candidate]) continue;
        for (int n = 0; n < 100; ++n) {
            if (GET(_stream, kAudioStreamPropertyVirtualFormat, _format) &&
                supportsExactPCM(candidate, _format, rate, bits)) return YES;
            usleep(10000);
        }
    }
    return NO;
}

- (NSString *)configure:(NSDictionary *)settings rate:(double)rate bits:(UInt32)bits {
    NSString *uid = settings[@"uid"];
    _followDefault = !uid.length;
    if (_followDefault) _device = systemDevice();
    else for (NSDictionary *item in StudioOutput.devices) {
        if ([item[@"uid"] isEqual:uid]) _device = [item[@"id"] unsignedIntValue];
    }
    if (!_device || !(_stream = outputStream(_device)) ||
        !GET(_device, kAudioDevicePropertyNominalSampleRate, _originalRate))
        return @"Selected audio output is unavailable. Choose a device in Settings.";
    _name = textProperty(_device, kAudioObjectPropertyName) ?: @"Audio output";
    _exact = [settings[@"mode"] isEqual:@"exact"];
    if (_exact || [settings[@"mode"] isEqual:@"exclusive"]) {
        pid_t owner;
        if (!GET(_device, kAudioDevicePropertyHogMode, owner) || owner != -1 ||
            !writeValue(_device, kAudioDevicePropertyHogMode, &owner, sizeof owner))
            return @"Exclusive access is unavailable on this output.";
        _hogged = YES;
        if (!GET(_device, kAudioDevicePropertyHogMode, owner) || owner != getpid())
            return @"Could not verify exclusive access.";
        // macOS can route shared audio elsewhere once we own the default device.
        // Hold this device until release, still checking ownership and liveness.
        _followDefault = NO;
        AudioObjectPropertyAddress volume = {kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                                             kAudioDevicePropertyScopeOutput, 0};
        if (!_exact && AudioObjectIsPropertySettable(_device, &volume, &_adjustable)) _adjustable = false;
    }
    if ((_exact || [settings[@"matchRate"] boolValue]) && rate != _originalRate) {
        _changedRate = YES;
        if (![self setRate:rate]) return @"This output cannot switch to the track’s sample rate.";
    }
    if (!GET(_stream, kAudioStreamPropertyVirtualFormat, _format)) return @"Cannot read the audio output format.";
    if (_exact) {
        if (![self selectExactPCM:rate bits:bits])
            return @"This track and output cannot preserve every stereo PCM sample. Try Exclusive with rate matching.";
    } else if (_format.mFormatID != kAudioFormatLinearPCM || !(_format.mFormatFlags & kAudioFormatFlagIsFloat) ||
        (_format.mFormatFlags & (kAudioFormatFlagIsNonInterleaved | kAudioFormatFlagIsBigEndian)) ||
        _format.mChannelsPerFrame != 2 || _format.mBitsPerChannel != 32 || _format.mBytesPerFrame != 8) {
        return @"This device needs a stereo Core Audio output.";
    }
    return self.validationError;
}

// When macOS redirects system controls, expose the owned device's hardware
// volume separately. Never use another device's level as a playback gain.
- (NSNumber *)deviceVolume {
    if (!_adjustable || !_hogged || _exact || systemDevice() == _device) return nil;
    Float32 level;
    if (!readValue(_device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                   kAudioDevicePropertyScopeOutput, 0, &level, sizeof level) || !(level >= 0 && level <= 1)) return nil;
    UInt32 muted;
    if (readValue(_device, kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, 0,
                  &muted, sizeof muted) && muted) return @0;
    return @(level);
}

- (BOOL)changeDeviceVolume:(Float32)level {
    pid_t owner;
    if (!(level >= 0 && level <= 1) || !self.deviceVolume ||
        !GET(_device, kAudioDevicePropertyHogMode, owner) || owner != getpid()) return NO;
    if (!writeScoped(_device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                     kAudioDevicePropertyScopeOutput, &level, sizeof level)) return NO;
    UInt32 muted;
    if (level > 0 && readValue(_device, kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, 0,
                               &muted, sizeof muted) && muted) {
        muted = 0;
        return writeScoped(_device, kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, &muted, sizeof muted);
    }
    return YES;
}

- (BOOL)toggleDeviceMute {
    pid_t owner;
    UInt32 muted;
    if (!self.deviceVolume || !GET(_device, kAudioDevicePropertyHogMode, owner) || owner != getpid() ||
        !readValue(_device, kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, 0, &muted, sizeof muted)) return NO;
    muted = !muted;
    return writeScoped(_device, kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, &muted, sizeof muted);
}

- (NSString *)validationError {
    pid_t owner;
    UInt32 alive;
    Format client, physical;
    double rate;
    if (_followDefault && systemDevice() != _device) return @"The system default output changed. Press Play to use it.";
    if (!GET(_device, kAudioDevicePropertyDeviceIsAlive, alive) || !alive)
        return @"The selected audio output disconnected.";
    if (_hogged && (!GET(_device, kAudioDevicePropertyHogMode, owner) || owner != getpid()))
        return @"Exclusive access to the output was lost.";
    if (!GET(_device, kAudioDevicePropertyNominalSampleRate, rate) || rate != _format.mSampleRate)
        return @"The output sample rate changed. Press Play to reconnect.";
    if (!GET(_stream, kAudioStreamPropertyVirtualFormat, client) || !samePCM(_format, client))
        return @"The Core Audio stream format changed. Press Play to reconnect.";
    if (_exact && (!GET(_stream, kAudioStreamPropertyPhysicalFormat, physical) || !samePCM(_format, physical)))
        return @"The device format no longer matches the bit-perfect stream.";
    if (_exact && !unityVolume(_device))
        return @"Output volume is muted or adjusted. Use Exclusive to keep your listening level.";
    return nil;
}

- (void)restore {
    if (_changedFormat && ![self setPhysical:_originalFormat]) NSLog(@"Could not restore the DAC format");
    if (_changedRate && ![self setRate:_originalRate]) NSLog(@"Could not restore the DAC sample rate");
    if (_hogged) {
        pid_t owner;
        if (GET(_device, kAudioDevicePropertyHogMode, owner) && owner == getpid())
            writeValue(_device, kAudioDevicePropertyHogMode, &owner, sizeof owner);
    }
    _changedRate = _changedFormat = _hogged = NO;
    _adjustable = false;
}
@end
