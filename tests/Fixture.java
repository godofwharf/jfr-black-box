import java.nio.file.Path;
import jdk.jfr.*;
import jdk.jfr.consumer.RecordingFile;
import java.nio.file.Files;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.util.concurrent.FutureTask;

public class Fixture {
    private static volatile byte[] sink;
    private static volatile long result;

    // Use a relative demo filename and a loopback-only server. Keep I/O recording
    // scoped to this workload so the demo excludes unrelated startup activity.
    private static void ioWorkload(Recording recording) throws Exception {
        var path = Files.createTempFile(Path.of("."), "jfr-black-box-demo-", ".bin");
        String[] events = {"FileRead", "FileWrite", "FileForce", "SocketRead", "SocketWrite"};
        try (var server = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
            var fileTask = new FutureTask<Void>(() -> {
                try (var out = new FileOutputStream(path.toFile())) {
                    for (int i = 0; i < 16; i++) {
                        out.write(new byte[4096]);
                        Thread.sleep(3);
                    }
                    out.getChannel().force(true);
                }
                try (var in = new FileInputStream(path.toFile())) {
                    while (in.read(new byte[8192]) > 0) Thread.sleep(2);
                }
                return null;
            });
            var serverTask = new FutureTask<Void>(() -> {
                try (var socket = server.accept()) {
                    socket.setSoTimeout(5000);
                    for (int i = 0; i < 12; i++) {
                        if (socket.getInputStream().readNBytes(1024).length != 1024) throw new java.io.EOFException();
                        Thread.sleep(5);
                        socket.getOutputStream().write(new byte[512]);
                    }
                }
                return null;
            });
            // Initialize JDK networking properties before enabling file events.
            try (var warmup = new Socket(server.getInetAddress(), server.getLocalPort());
                 var peer = server.accept()) {
                warmup.getOutputStream().write(1);
                peer.getInputStream().read();
            }
            for (String event : events) recording.enable("jdk." + event).withStackTrace().withoutThreshold();
            new Thread(fileTask, "demo-file-worker").start();
            new Thread(serverTask, "demo-socket-worker").start();
            try (var client = new Socket(server.getInetAddress(), server.getLocalPort())) {
                client.setSoTimeout(5000);
                for (int i = 0; i < 12; i++) {
                    client.getOutputStream().write(new byte[1024]);
                    if (client.getInputStream().readNBytes(512).length != 512) throw new java.io.EOFException();
                    Thread.sleep(2);
                }
            }
            fileTask.get();
            serverTask.get();
        } finally {
            for (String event : events) recording.disable("jdk." + event);
            Files.deleteIfExists(path);
        }
    }

    private static void workload() throws InterruptedException {
        var lock = new Object();
        synchronized (lock) { lock.wait(5); }
        long value = 7;
        for (int i = 0; i < 300; i++) {
            sink = new byte[128 * 1024];
            for (int j = 0; j < 500000; j++) value = Long.rotateLeft(value * 31 + j, 7);
        }
        result = value;
        System.gc();
    }
    @Name("example.Order")
    static class Order extends Event {
        long amount;
        String region;
    }

    @Name("example.Measurement")
    static class Measurement extends Event {
        boolean valid = true;
        byte delta = -7;
        short small = -2000;
        int requests = 123456;
        long large = 9007199254740993L;
        float ratio = 0.125f;
        double temperature = -2.75;
        String missing;
        String label = "λ😀";
        int chunk_id = 42;
    }
    public static void main(String[] args) throws Exception {
        boolean benchmark = args.length > 1 && args[1].equals("--benchmark");
        boolean demo = benchmark || (args.length > 1 && args[1].equals("--demo"));
        try (var recording = demo ? new Recording() : new Recording(Configuration.getConfiguration("profile"))) {
            if (demo) {
                recording.enable(Order.class).withStackTrace();
                for (String name : new String[] {"ThreadSleep", "JavaMonitorWait", "Compilation",
                    "GarbageCollection", "ObjectAllocationSample", "ThreadPark"}) {
                    recording.enable("jdk." + name).withStackTrace().withoutThreshold();
                }
                recording.enable("jdk.ExecutionSample").withPeriod(java.time.Duration.ofMillis(5));
            }
            recording.start();
            if (demo && !benchmark) {
                recording.enable("jdk.ClassLoad").withoutThreshold();
                ioWorkload(recording);
                recording.enable("jdk.JavaExceptionThrow").withStackTrace();
                try { throw new IllegalArgumentException("Example validation failure"); }
                catch (IllegalArgumentException expected) { /* recorded */ }
                recording.disable("jdk.JavaExceptionThrow");
            }
            if (demo) workload();
            else new Measurement().commit();
            var random = new java.util.Random(42);
            for (int i = 0; i < (benchmark ? 300000 : 10000); i++) {
                var order = new Order();
                order.begin();
                order.amount = benchmark ? random.nextInt(100000) : i;
                order.region = (benchmark ? random.nextBoolean() : i % 2 == 0) ? "Paris" : "東京";
                if (i % 500 == 0) Thread.sleep(benchmark ? 1 : 10);
                order.commit();
            }
            recording.stop();
            recording.dump(Path.of(args[0]));
        }
        if (demo) return;
        try (var file = new RecordingFile(Path.of(args[0]));
             var writer = Files.newBufferedWriter(Path.of(args[0].replaceFirst("\\.jfr$", ".tsv")))) {
            while (file.hasMoreEvents()) {
                var event = file.readEvent();
                if (!event.getEventType().getName().equals("example.Order")) continue;
                var start = event.getStartTime();
                long nanos = start.getEpochSecond() * 1000000000L + start.getNano();
                writer.write(event.getLong("amount") + "\t" + nanos + "\t" + event.getDuration().toNanos()
                    + "\t" + event.getThread().getJavaName() + "\n");
            }
        }
    }
}
