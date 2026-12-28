// Test only, never part of the app: loaded into a running OTS by scripts/smoke-test-update.js
// (DYLD_INSERT_LIBRARIES). It answers the updater's requests to github.com and api.github.com from the
// test's own server on 127.0.0.1:$OTS_FAKE_GITHUB_PORT, so the app itself runs exactly as it was built.
#import <Foundation/Foundation.h>
#import <objc/runtime.h>

@interface FakeGitHub : NSURLProtocol
@property (nonatomic, strong) NSURLSessionDataTask *task;
@end

@implementation FakeGitHub
+ (BOOL)canInitWithRequest:(NSURLRequest *)request {
    return [@[@"github.com", @"api.github.com"] containsObject:request.URL.host ?: @""];
}
+ (NSURLRequest *)canonicalRequestForRequest:(NSURLRequest *)request { return request; }
- (void)startLoading {
    NSURL *asked = self.request.URL;
    NSString *local = [NSString stringWithFormat:@"http://127.0.0.1:%s/%@%@", getenv("OTS_FAKE_GITHUB_PORT"), asked.host, asked.path];
    NSURLSession *session = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.ephemeralSessionConfiguration];
    // The client is only to be called on the thread that called startLoading.
    CFRunLoopRef loop = (CFRunLoopRef)CFRetain(CFRunLoopGetCurrent());
    NSString *mode = NSRunLoop.currentRunLoop.currentMode ?: NSDefaultRunLoopMode;
    self.task = [session dataTaskWithURL:[NSURL URLWithString:local] completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        CFRunLoopPerformBlock(loop, (__bridge CFStringRef)mode, ^{ [self answer:asked data:data response:response error:error]; });
        CFRunLoopWakeUp(loop);
        CFRelease(loop);
    }];
    [self.task resume];
}
- (void)answer:(NSURL *)asked data:(NSData *)data response:(NSURLResponse *)response error:(NSError *)error {
    NSLog(@"fake GitHub: %@ %ld, %lu bytes, %@", asked, (long)((NSHTTPURLResponse *)response).statusCode, (unsigned long)data.length, error);
    if (error) { [self.client URLProtocol:self didFailWithError:error]; return; }
    NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
    NSHTTPURLResponse *answer = [[NSHTTPURLResponse alloc] initWithURL:asked statusCode:http.statusCode HTTPVersion:@"HTTP/1.1" headerFields:http.allHeaderFields];
    [self.client URLProtocol:self didReceiveResponse:answer cacheStoragePolicy:NSURLCacheStorageNotAllowed];
    [self.client URLProtocol:self didLoadData:data];
    [self.client URLProtocolDidFinishLoading:self];
}
- (void)stopLoading { [self.task cancel]; }
@end

// A session reads the protocols from its configuration; the shared one from the registered classes.
static IMP originalProtocolClasses;
static NSArray *protocolClasses(id self, SEL command) {
    NSArray *own = ((NSArray *(*)(id, SEL))originalProtocolClasses)(self, command) ?: @[];
    return [@[FakeGitHub.class] arrayByAddingObjectsFromArray:own];
}

// What the app tells the page about the update (shown on the 更新 button) also goes to the app's output.
static IMP originalEvaluate;
static void evaluate(id self, SEL command, NSString *text, id handler) {
    if ([text containsString:@"otsAppUpdateStatus"] && ![text containsString:@"\"downloading\""]) NSLog(@"update status: %@", text);
    ((void (*)(id, SEL, NSString *, id))originalEvaluate)(self, command, text, handler);
}

__attribute__((constructor)) static void install(void) {
    unsetenv("DYLD_INSERT_LIBRARIES");   // the tools the updater starts (ditto, codesign) are not to load this
    [NSURLProtocol registerClass:FakeGitHub.class];
    Class configuration = object_getClass(NSURLSessionConfiguration.ephemeralSessionConfiguration);
    Method method = class_getInstanceMethod(configuration, @selector(protocolClasses));
    originalProtocolClasses = method_setImplementation(method, (IMP)protocolClasses);
    Method script = class_getInstanceMethod(NSClassFromString(@"WKWebView"), NSSelectorFromString(@"evaluateJavaScript:completionHandler:"));
    originalEvaluate = method_setImplementation(script, (IMP)evaluate);
}
