await new Promise(resolve => setTimeout(resolve, 300));
console.error("intentional slow fixture failure");
process.exit(1);
