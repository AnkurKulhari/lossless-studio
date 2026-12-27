// A simulated Mac output. No call in this test reads or changes a real device.
#import "../src/output.h"
#import <AudioToolbox/AudioHardwareService.h>
#include <assert.h>
#include <unistd.h>

static AudioDeviceID selected = 107;
static pid_t owner = -1;
static UInt32 alive = 1;
static Float32 volume = 0;
static Float32 deviceLevel = 0.5;
static Boolean adjustable = true;
static UInt32 muted = 0;
static Format format = {44100, kAudioFormatLinearPCM, kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
                        8, 1, 8, 2, 32, 0};

static OSStatus readProperty(AudioObjectID object, AudioObjectPropertySelector key, void *value) {
    if (key == kAudioHardwarePropertyDefaultOutputDevice) {
        *(AudioDeviceID *)value = selected;
        return noErr;
    }
    assert(object == 107 || object == 108);
    switch (key) {
        case kAudioHardwareServiceDeviceProperty_VirtualMainVolume: *(Float32 *)value = deviceLevel; break;
        case kAudioDevicePropertyMute: *(UInt32 *)value = muted; break;
        case kAudioDevicePropertyStreams: *(AudioStreamID *)value = 108; break;
        case kAudioDevicePropertyDeviceIsAlive: *(UInt32 *)value = alive; break;
        case kAudioDevicePropertyHogMode: *(pid_t *)value = owner; break;
        case kAudioDevicePropertyNominalSampleRate: *(double *)value = format.mSampleRate; break;
        case kAudioDevicePropertyVolumeDecibels: *(Float32 *)value = volume; break;
        case kAudioStreamPropertyPhysicalFormat:
        case kAudioStreamPropertyVirtualFormat: *(Format *)value = format; break;
        default: return kAudioHardwareUnknownPropertyError;
    }
    return noErr;
}

static OSStatus setProperty(AudioObjectID object, AudioObjectPropertyAddress *address, void *value) {
    assert(object == 107);
    AudioObjectPropertySelector key = address->mSelector;
    if (key == kAudioHardwareServiceDeviceProperty_VirtualMainVolume || key == kAudioDevicePropertyMute) {
        assert(address->mScope == kAudioDevicePropertyScopeOutput && owner == getpid());
        if (key == kAudioDevicePropertyMute) muted = *(UInt32 *)value;
        else deviceLevel = *(Float32 *)value;
        return noErr;
    }
    if (key == kAudioDevicePropertyHogMode) {
        owner = owner == -1 ? getpid() : -1;
        selected = owner == -1 ? 107 : 93; // Shared apps move to the speakers.
    } else if (key == kAudioDevicePropertyNominalSampleRate) format.mSampleRate = *(double *)value;
    else assert(0);
    return noErr;
}

#define AudioObjectGetPropertyData(o,a,q,d,n,v) readProperty(o,(a)->mSelector,v)
#define AudioObjectGetPropertyDataSize(o,a,q,d,n) ((void)(o),(void)(a),*(n)=sizeof(AudioStreamID),noErr)
#define AudioObjectHasProperty(o,a) ((a)->mSelector == kAudioDevicePropertyVolumeDecibels)
#define AudioObjectIsPropertySettable(o,a,b) ((void)(a),*(b)=adjustable,noErr)
#define AudioObjectSetPropertyData(o,a,q,d,n,v) ((void)(n),setProperty(o,a,v))
#import "../src/output.m"
#import "../src/playback.m"

int main(void) {
    @autoreleasepool {
        for (NSString *mode in @[@"exclusive", @"exact", @"shared"]) {
            output = [StudioOutput new];
            NSDictionary *settings = @{@"uid": @"", @"mode": mode, @"matchRate": @YES};
            assert(![output configure:settings rate:48000 bits:24]);
            assert(output.device == 107 && output.format.mSampleRate == 48000);
            assert(!output.validationError);
            if ([mode isEqual:@"exclusive"]) {
                generation = @1;
                assert(output.deviceVolume.floatValue == 0.5);
                studio_audio_command(NULL, "{\"generation\":1,\"action\":\"volume\",\"gain\":0.25}");
                dispatch_sync(worker(), ^{});
                assert(player.target == 0.25 && deviceLevel == 0.5);
                studio_audio_command(NULL, "{\"generation\":1,\"action\":\"deviceVolume\",\"level\":1}");
                dispatch_sync(worker(), ^{});
                assert(deviceLevel == 1 && player.target == 0.25);
                handleVolumeKey(NX_KEYTYPE_SOUND_DOWN);
                assert(deviceLevel == 0.9375 && player.target == 0.25);
                handleVolumeKey(NX_KEYTYPE_SOUND_UP);
                assert(deviceLevel == 1 && player.target == 0.25);
                handleVolumeKey(NX_KEYTYPE_MUTE);
                assert(muted && player.target == 0.25 && output.deviceVolume.floatValue == 0);
                handleVolumeKey(NX_KEYTYPE_SOUND_DOWN);
                assert(muted && deviceLevel == 1);
                selected = 0;
                assert([output changeDeviceVolume:0.5] && !muted && deviceLevel == 0.5);
                assert(![output changeDeviceVolume:1.1] && ![output changeDeviceVolume:NAN]);
                selected = 107;
                assert(!output.deviceVolume && ![output changeDeviceVolume:1]);
                selected = 93;
                owner = -1;
                assert(![output changeDeviceVolume:1] && ![output toggleDeviceMute]);
                owner = getpid();
            } else {
                assert(!output.deviceVolume && ![output changeDeviceVolume:1] && ![output toggleDeviceMute]);
            }
            assert(deviceLevel == 0.5 && !muted);
            if ([mode isEqual:@"shared"]) {
                selected = 93;
                assert(output.validationError);
                selected = 107;
            } else {
                assert(selected == 93 && owner == getpid());
                volume = -20;
                assert((output.validationError != nil) == [mode isEqual:@"exact"]);
                volume = 0;
                alive = 0;
                assert(output.validationError);
                alive = 1;
            }
            [output restore];
            assert(![output changeDeviceVolume:1]);
            assert(owner == -1 && format.mSampleRate == 44100);
        }
        adjustable = false;
        output = [StudioOutput new];
        assert(![output configure:@{@"mode": @"exclusive"} rate:44100 bits:24]);
        assert(!output.deviceVolume && ![output changeDeviceVolume:1]);
        [output restore];
    }
}
