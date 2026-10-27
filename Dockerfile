# Use official Node.js 22 LTS base image
FROM node:22-alpine

# Install build dependencies if needed for native modules
RUN apk add --no-cache python3 make g++

WORKDIR /app

# Install production dependencies first (caching layer)
COPY package*.json ./
RUN npm install --omit=dev

# Copy application files
COPY . .

# Create persistent data directory
RUN mkdir -p /data

# Default environment variables
ENV NODE_ENV=production
ENV PORT=3000
ENV DB_PATH=/data/customer_loyalty.db

# Expose port
EXPOSE 3000

# Start server
CMD ["node", "server.js"]
