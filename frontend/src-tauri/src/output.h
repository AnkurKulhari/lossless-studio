#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>

typedef AudioStreamBasicDescription Format;

@interface StudioOutput : NSObject
@property(nonatomic, readonly) Format format;
@property(nonatomic, readonly) NSString *name;
@property(nonatomic, readonly) BOOL exact;
@property(nonatomic, readonly) NSNumber *deviceVolume;
@property(nonatomic, readonly) AudioDeviceID device;
+ (NSArray *)devices;
- (NSString *)configure:(NSDictionary *)settings rate:(double)rate bits:(UInt32)bits;
- (NSString *)validationError;
- (BOOL)changeDeviceVolume:(Float32)level;
- (BOOL)toggleDeviceMute;
- (void)restore;
@end

BOOL supportsExactPCM(Format physical, Format client, double rate, UInt32 bits);
