package top.jinso.tacit.audio;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.file.Files;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import kotlin.Unit;

public final class AudioPressureProbe {
    private static final int RATE = 16_000;
    private static final int CLIP = 30 * RATE;
    private static final int ENVELOPE_BYTES = 29;

    public static void main(String[] args) throws Exception {
        switch (args[0]) {
            case "queue" -> queue(Integer.parseInt(args[1]), Boolean.parseBoolean(args[2]));
            case "journal" -> journal(Integer.parseInt(args[1]), false);
            case "steady" -> journal(Integer.parseInt(args[1]), true);
            default -> throw new IllegalArgumentException(args[0]);
        }
    }

    private static void queue(int requested, boolean drain) {
        var work = new ArrayDeque<Runnable>();
        var journalWork = new ArrayDeque<Runnable>();
        var queue = new PendingAudioWrites();
        var protectedWrites = new DailyAudioWrites(journalWork::addLast);
        var session = new CaptureSession();
        var saved = new AtomicInteger();
        var protectedSamples = new AtomicInteger();
        short[] pcm = new short[CLIP];
        long base = heapMiB();
        int submitted = 0;
        int paused = 0;
        for (int block = 0; block < requested; block++) {
            var reservation = queue.reserve();
            if (reservation == null) {
                paused++;
                continue;
            }
            long start = block * 30_000L;
            short marker = (short) (block + 1);
            Arrays.fill(pcm, marker);
            var draft = protectedWrites.new Draft(new DailyBlock(start, "probe-run",
                    (long) block * CLIP, session.getDailyId(), null, UUID.randomUUID().toString()));
            for (int size = RATE; size <= CLIP; size += RATE) {
                draft.protect(pcm, size, (offset, part) -> {
                    protectedSamples.addAndGet(part.length);
                    return Unit.INSTANCE;
                });
            }
            queue.enqueuePcm(work::addLast, "probe-run", start, pcm, session, () -> session,
                    () -> Unit.INSTANCE, reservation, copy -> {
                        check(copy.length == CLIP && copy[0] == marker && copy[CLIP - 1] == marker);
                        saved.incrementAndGet();
                        return Unit.INSTANCE;
                    });
            submitted++;
        }
        check(submitted == Math.min(requested, 12) && work.size() == submitted);
        check(paused == requested - submitted);
        System.out.printf(Locale.ROOT,
                "requested=%d submitted=%d paused=%d virtualSeconds=%d pcmBytesRetained=%d writeTasks=%d "
                + "checkpointTasks=%d heapBaselineMiB=%d heapRetainedMiB=%d maxHeapMiB=%d%n",
                requested, submitted, paused, requested * 30, (long) submitted * CLIP * 2, work.size(),
                journalWork.size(), base, heapMiB(), Runtime.getRuntime().maxMemory() / 1_048_576);
        if (drain) {
            while (!journalWork.isEmpty()) journalWork.removeFirst().run();
            while (!work.isEmpty()) work.removeFirst().run();
            check(saved.get() == submitted);
            check(protectedSamples.get() == Math.min(submitted, 2) * CLIP);
            var resumed = queue.reserve();
            check(resumed != null);
            queue.enqueuePcm(Runnable::run, "resumed-run", requested * 30_000L, new short[] { 7 },
                    session, () -> session, () -> Unit.INSTANCE, resumed, copy -> {
                        check(copy.length == 1 && copy[0] == 7);
                        saved.incrementAndGet();
                        return Unit.INSTANCE;
                    });
            check(saved.get() == submitted + 1 && queue.getHasCapacity());
            System.out.printf(Locale.ROOT, "afterRelease saved=%d resumed=1 protectedSamples=%d heapMiB=%d%n",
                    submitted, protectedSamples.get(), heapMiB());
        }
    }

    // The journal handles framing, truncation, file I/O and recovery. A synthetic
    // envelope keeps the host probe independent of Android Keystore and SQLCipher.
    private static DailyAudioJournal openJournal(File dir) {
        return new DailyAudioJournal(dir,
                (binding, bytes) -> Arrays.copyOf(bytes, bytes.length + ENVELOPE_BYTES),
                (binding, bytes) -> Arrays.copyOf(bytes, bytes.length - ENVELOPE_BYTES));
    }

    private static void journal(int blocks, boolean steady) throws Exception {
        File dir = Files.createTempDirectory("tacit-journal-probe-").toFile();
        try {
            var writer = openJournal(dir);
            short[] oneSecond = new short[RATE];
            AtomicInteger appends = new AtomicInteger(), complete = new AtomicInteger();
            String[] lastId = {null};
            long[] journalBytes = {0};
            var daily = new DailyAudioBuffer(run -> Unit.INSTANCE,
                    (pcm, start, run, frame, tail) -> {
                        check(pcm.length == CLIP && !tail);
                        complete.incrementAndGet();
                        if (steady) writer.remove(lastId[0]);
                        return Unit.INSTANCE;
                    },
                    run -> Unit.INSTANCE,
                    new kotlin.jvm.functions.Function5<short[], Integer, Long, String, Long, Unit>() {
                        private DailyBlock block;
                        private int written;
                        @Override public Unit invoke(short[] pcm, Integer size, Long start, String run, Long frame) {
                            if (written == 0) {
                                lastId[0] = UUID.randomUUID().toString();
                                block = new DailyBlock(start, run, frame, "probe-session", null, lastId[0]);
                            }
                            short[] slice = Arrays.copyOfRange(pcm, written, size);
                            writer.append(block, written, slice);
                            journalBytes[0] += slice.length * 2L + ENVELOPE_BYTES + 4;
                            appends.incrementAndGet();
                            written = size == CLIP ? 0 : size;
                            return Unit.INSTANCE;
                        }
                    }, () -> Unit.INSTANCE);
            long start = System.nanoTime();
            for (int second = 1; second <= 30 * blocks; second++) {
                Arrays.fill(oneSecond, (short) second);
                daily.append(oneSecond, oneSecond.length, second * 1000L);
                daily.checkpoint(false);
            }
            if (steady) {
                check(complete.get() == blocks && appends.get() == blocks * 30 && dirSize(dir) == 0);
                System.out.printf(Locale.ROOT, "virtualSeconds=%d checkedAppends=%d fullBlocks=%d "
                        + "journalBytesExcludingHeaders=%d residualBytes=0 stageMs=%.1f heapMiB=%d%n",
                        blocks * 30, appends.get(), complete.get(), journalBytes[0],
                        (System.nanoTime() - start) / 1e6, heapMiB());
                return;
            }
            // Leave a tenth of a second unverified and tear the last persisted frame.
            daily.append(new short[RATE / 10], RATE / 10, blocks * 30_000L + 100);
            File lastFile = new File(dir, lastId[0] + ".enc");
            try (var torn = new RandomAccessFile(lastFile, "rw")) {
                torn.setLength(torn.length() - 3);
            }
            System.out.printf(Locale.ROOT,
                    "virtualSeconds=%d checkedAppends=%d fullBlocks=%d journalBytesAfterTear=%d "
                    + "journalBytesExcludingHeaders=%d stageMs=%.1f%n",
                    blocks * 30, appends.get(), complete.get(), dirSize(dir), journalBytes[0],
                    (System.nanoTime() - start) / 1e6);

            start = System.nanoTime();
            var recovery = openJournal(dir);
            var ids = new HashSet<String>();
            long[] recovered = {0};
            check(recovery.recover((block, samples) -> {
                check(ids.add(block.getId()));
                int blockIndex = (int) (block.getFirstFrame() / CLIP);
                int expected = blockIndex == blocks - 1 ? CLIP - RATE : CLIP;
                check(samples.length == expected);
                for (int i = 0; i < samples.length; i++) {
                    check(samples[i] == (short) (blockIndex * 30 + i / RATE + 1));
                }
                recovered[0] += samples.length;
                return Unit.INSTANCE;
            }));
            check(ids.size() == blocks);
            check(recovered[0] == blocks * (long) CLIP - RATE);
            check(openJournal(dir).recover((block, samples) -> { throw new AssertionError("duplicate journal replay"); }));
            check(dirSize(dir) == 0);
            System.out.printf(Locale.ROOT, "recoveredBlocks=%d recoveredSamples=%d recoveredSeconds=%d "
                    + "secondReplayBlocks=0 residualBytes=0 recoverMs=%.1f%n",
                    ids.size(), recovered[0], recovered[0] / RATE, (System.nanoTime() - start) / 1e6);
        } finally {
            for (File file : dir.listFiles()) Files.delete(file.toPath());
            Files.delete(dir.toPath());
        }
    }

    private static long dirSize(File dir) {
        return Arrays.stream(dir.listFiles()).mapToLong(File::length).sum();
    }

    private static long heapMiB() {
        System.gc();
        var runtime = Runtime.getRuntime();
        return (runtime.totalMemory() - runtime.freeMemory()) / 1_048_576;
    }

    private static void check(boolean success) {
        if (!success) throw new AssertionError();
    }
}
