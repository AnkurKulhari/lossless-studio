#import <AppKit/AppKit.h>
#import <MediaPlayer/MediaPlayer.h>

typedef void (*RemoteCallback)(int, double);

static void registerCommands(RemoteCallback send) {
    MPRemoteCommandCenter *remote = MPRemoteCommandCenter.sharedCommandCenter;
    NSArray<MPRemoteCommand *> *commands = @[
        remote.playCommand, remote.pauseCommand, remote.togglePlayPauseCommand,
        remote.nextTrackCommand, remote.previousTrackCommand, remote.changePlaybackPositionCommand
    ];
    [commands enumerateObjectsUsingBlock:^(MPRemoteCommand *command, NSUInteger index, BOOL * __unused stop) {
        [command addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
            double time = [event isKindOfClass:MPChangePlaybackPositionCommandEvent.class]
                ? ((MPChangePlaybackPositionCommandEvent *)event).positionTime : 0;
            send((int)index, time);
            return MPRemoteCommandHandlerStatusSuccess;
        }];
    }];
}

// Metadata and artwork are always published on the main queue. A delayed cover
// must never replace the image for a newer album or reset its playback clock.
static NSURL *coverURL;
static NSURLSessionDataTask *download;
static MPMediaItemArtwork *artwork;
static NSTimeInterval startTime;

static void loadCover(NSURL *url) {
    [download cancel];
    coverURL = url;
    artwork = nil;
    if (!url) return;
    download = [NSURLSession.sharedSession dataTaskWithURL:url completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        if (error && error.code != NSURLErrorCancelled) NSLog(@"Artwork request failed: %@", error);
        if (error || !data.length || ((NSHTTPURLResponse *)response).statusCode != 200) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (url != coverURL) return;
            NSImage *image = [[NSImage alloc] initWithData:data];
            if (!image) return;
            artwork = [[MPMediaItemArtwork alloc] initWithBoundsSize:image.size requestHandler:^NSImage *(CGSize __unused size) {
                return image;
            }];
            MPNowPlayingInfoCenter *center = MPNowPlayingInfoCenter.defaultCenter;
            NSMutableDictionary *info = center.nowPlayingInfo.mutableCopy;
            if (center.playbackState == MPNowPlayingPlaybackStatePlaying) {
                info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = @(NSProcessInfo.processInfo.systemUptime - startTime);
            }
            info[MPMediaItemPropertyArtwork] = artwork;
            center.nowPlayingInfo = info;
        });
    }];
    [download resume];
}

void studio_media_update(RemoteCallback send, const char *title, const char *artist,
                         const char *album, const char *cover, double duration, double position,
                         bool playing, bool comparing) {
    NSString *name = @(title), *performer = @(artist), *record = @(album);
    NSURL *url = cover[0] ? [NSURL URLWithString:@(cover)] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
        static dispatch_once_t once;
        dispatch_once(&once, ^{ registerCommands(send); });
        MPRemoteCommandCenter *remote = MPRemoteCommandCenter.sharedCommandCenter;
        remote.nextTrackCommand.enabled = !comparing;
        remote.previousTrackCommand.enabled = !comparing;
        remote.changePlaybackPositionCommand.enabled = duration > 0;
        if (![url isEqual:coverURL] && url != coverURL) loadCover(url);
        startTime = NSProcessInfo.processInfo.systemUptime - position;
        NSMutableDictionary *info = [@{
            MPMediaItemPropertyTitle: name,
            MPMediaItemPropertyArtist: performer,
            MPMediaItemPropertyAlbumTitle: record,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: @(position),
            MPNowPlayingInfoPropertyPlaybackRate: @(playing ? 1.0 : 0.0)
        } mutableCopy];
        if (duration > 0) info[MPMediaItemPropertyPlaybackDuration] = @(duration);
        if (artwork) info[MPMediaItemPropertyArtwork] = artwork;
        MPNowPlayingInfoCenter *center = MPNowPlayingInfoCenter.defaultCenter;
        center.nowPlayingInfo = info;
        center.playbackState = playing ? MPNowPlayingPlaybackStatePlaying : MPNowPlayingPlaybackStatePaused;
    });
}
